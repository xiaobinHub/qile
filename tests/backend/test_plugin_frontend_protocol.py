"""Frontend SDK checks belong to module delivery. Business routes use the active worker."""
from unittest.mock import patch
from fastapi.testclient import TestClient

from lele_growth.accounts_app import create_app
from lele_growth.child_service import ApiError
from lele_growth.plugins.catalog import register_release
from lele_growth.plugins.manifest import validate_manifest
from lele_growth.plugins.policy import active_context
from tests.backend.test_plugin_lifecycle import PluginDatabaseCase
from tests.backend.test_plugin_manifest import manifest


class FrontendProtocolTests(PluginDatabaseCase):
    def setUp(self):
        super().setUp()
        self.data = manifest(self.plugin_id)
        self.data['version'] = '1.0.1'
        self.data['frontendApi']['minMinor'] = 1
        self.data['backend'] = {'entryModule': 'frontend_protocol_fixture'}
        self.service.transaction(lambda cur: register_release(cur, self.data, artifact_sha256='b' * 64,
            source_commit='frontend-protocol', config_schema={'type': 'object', 'properties': {}}, activate=True), exclusive=True)
        self.publish()
        self.install()
        self.release_id = self.service.transaction(lambda cur: cur.execute(
            'SELECT active_release_id FROM lele.plugin_catalog WHERE id=%s', (self.plugin_id,)).fetchone()[0])
        self.token, self.csrf, _ = self.sessions['owner']

    def client(self):
        app = create_app(self.path)
        client = TestClient(app)
        client.cookies.set('lele_parent', self.token)
        return client

    def test_manifest_accepts_frontend_1_1_and_rejects_unknown_major_or_required_minor(self):
        self.assertEqual(validate_manifest(self.data), self.data)
        for protocol in ({'major': 1, 'minMinor': 2}, {'major': 2, 'minMinor': 0}):
            with self.subTest(protocol=protocol), self.assertRaises(ApiError):
                validate_manifest({**self.data, 'frontendApi': protocol})

    def test_entry_rejects_old_missing_and_malformed_clients_before_serving_a_module(self):
        path = '/api/' + self.ppath('entry')
        with self.client() as client:
            for advertised in (None, '1.0', '2.0', 'bad', '1.-1'):
                headers = {} if advertised is None else {'X-Plugin-Frontend-Api': advertised}
                response = client.get(path, headers=headers)
                self.assertEqual(response.status_code, 409, response.text)
                self.assertEqual(response.json()['kind'], 'plugin_frontend_incompatible')
            response = client.get(path, headers={'X-Plugin-Frontend-Api': '1.1'})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()['frontendApi'], {'major': 1, 'minMinor': 1})

    def test_runtime_uses_current_routes_with_old_browser_headers(self):
        current = self.service.transaction(lambda cur: register_release(cur, {**self.data, 'version': '1.0.2'},
            artifact_sha256='c' * 64, source_commit='frontend-protocol-updated',
            config_schema={'type': 'object', 'properties': {}}, activate=True), exclusive=True)
        self.assertNotEqual(current['release_id'], self.release_id)
        headers = {'X-Plugin-Release': self.release_id, 'X-Plugin-Frontend-Api': '1.0',
                   'x-csrf-token': self.csrf, 'origin': self.service.config['parent_origin']}
        prefix = '/api/' + self.ppath('runtime')

        def serve(context, action, payload, **kwargs):
            self.assertEqual(context['releaseId'], current['release_id'])
            self.assertEqual(action, 'handle_request')
            if payload['path'] == 'read':
                self.assertEqual(payload, {'path': 'read', 'method': 'GET', 'body': {}})
                return {'ok': True, 'data': {'version': context['version']}}
            self.assertEqual(payload, {'path': 'retired', 'method': 'POST', 'body': {'selected': 'old'}})
            return {'ok': False, 'error': {'code': 'ACTION_UNAVAILABLE', 'message': '此接口已下线。'}}

        with patch('lele_growth.plugins.gateway.RuntimeClient.call', side_effect=serve) as worker, self.client() as client:
            response = client.get(prefix + '/read', headers=headers)
            self.assertEqual(response.json(), {'ok': True, 'data': {'version': '1.0.2'}})
            response = client.post(prefix + '/retired', headers=headers, json={'selected': 'old'})
            self.assertEqual(response.json(), {'ok': False, 'error': {
                'code': 'ACTION_UNAVAILABLE', 'message': '此接口已下线。'}})
            self.assertEqual(worker.call_count, 2)

    def test_updating_error_marks_only_rejection_before_dispatch(self):
        def mark(state):
            self.service.transaction(lambda cur: cur.execute(
                'UPDATE lele.plugin_catalog SET operation_state=%s WHERE id=%s', (state, self.plugin_id)))

        def dispatched(*args, **kwargs):
            mark('updating')
            return {'ok': True, 'data': {}}

        path = '/api/' + self.ppath('runtime/read')
        mark('updating')
        with self.client() as client, patch('lele_growth.plugins.gateway.RuntimeClient.call', side_effect=dispatched) as worker:
            before = client.get(path)
            self.assertEqual(before.status_code, 503)
            self.assertEqual(before.json()['kind'], 'plugin_updating')
            self.assertEqual(before.json()['dispatchState'], 'not_dispatched')
            worker.assert_not_called()
            mark('ready')
            after = client.get(path)
            self.assertEqual(after.status_code, 503)
            self.assertEqual(after.json()['kind'], 'plugin_updating')
            self.assertNotIn('dispatchState', after.json())
            worker.assert_called_once()

    def test_runtime_admission_rechecks_release_before_calling_worker(self):
        from deploy.plugin_runtime import PluginRuntimeService
        import tempfile

        with tempfile.TemporaryDirectory(prefix='runtime-admission-') as root:
            runtime = PluginRuntimeService(self.service, root)
            try:
                current = self.service.transaction(lambda cur: active_context(cur, self.plugin_id, self.a['id']))
                signed = runtime.gateway.signer.issue(current)
                # The gateway has signed the request. Deployment starts before the runtime receives it.
                self.service.transaction(lambda cur: cur.execute(
                    "UPDATE lele.plugin_catalog SET operation_state='updating' WHERE id=%s", (self.plugin_id,)))
                with patch.object(runtime.supervisor, 'call') as worker, self.assertRaises(ApiError) as error:
                    runtime.call(signed, 'handle_request', {'path': 'write', 'method': 'POST', 'body': {}})
                self.assertEqual(error.exception.kind, 'plugin_updating')
                self.assertEqual(error.exception.dispatch_state, 'not_dispatched')
                worker.assert_not_called()
            finally:
                runtime.close()

    def test_legacy_plugin_still_accepts_an_old_host_without_the_header(self):
        self.data['frontendApi']['minMinor'] = 0
        self.data['version'] = '1.0.2'
        self.service.transaction(lambda cur: register_release(cur, self.data, artifact_sha256='c' * 64,
            source_commit='frontend-protocol-legacy', config_schema={'type': 'object', 'properties': {}}, activate=True), exclusive=True)
        with self.client() as client:
            response = client.get('/api/' + self.ppath('entry'))
        self.assertEqual(response.status_code, 200, response.text)

    def test_signed_job_attempt_cannot_be_forged(self):
        from tests.backend.test_plugin_runtime import scope
        from lele_growth.plugins.gateway import ContextSigner
        signer = ContextSigner()
        context = signer.issue(scope(), job_id='test-job', job_attempt=1)
        self.assertEqual(signer.verify(context)['jobAttempt'], 1)
        with self.assertRaises(ApiError):
            signer.verify({**context, 'jobAttempt': 2})
