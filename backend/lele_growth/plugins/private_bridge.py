"""Unix bridge for private plugin records, credentials and operations."""
from __future__ import annotations

from datetime import datetime, timezone
import time
import uuid

from lele_growth.child_service import require
from . import library_sessions, private_store
from .policy import active_context, assert_fences, load_context, row_dict


class PluginBridge:
    def __init__(self, service, vault):
        self.service = service
        self.vault = vault

    @staticmethod
    def _vault_available(vault):
        require(vault is not None, 503, '插件凭据能力尚未配置。', 'plugin_vault_unavailable')
        return vault

    def handle(self, context, action, payload):
        require(isinstance(payload, dict), 400, '插件Bridge请求不正确。', 'plugin_invalid_bridge_request')
        plugin_id = context.get('pluginId')
        child_id = context.get('childId')
        actor_id = context.get('actorId')
        job = actor_id is None and isinstance(context.get('jobId'), str)
        require(isinstance(plugin_id, str) and isinstance(child_id, str) and (isinstance(actor_id, str) or job),
                403, '插件上下文不正确。', 'plugin_context_invalid')
        if action.startswith('reading.'):
            from . import library_reading
            require(plugin_id == library_sessions.PLUGIN_ID and not job and isinstance(actor_id, str),
                    403, '无权操作阅读记录。', 'plugin_capability_denied')
            return {'ok': True, 'data': library_reading.handle(self.service, context, action, payload)}
        if plugin_id == 'english-learning' or action.startswith('english.'):
            require(plugin_id == 'english-learning' and action.startswith('english.'),
                    403, '此插件不能执行该学习操作。', 'plugin_capability_denied')
            return self._english(context, action.removeprefix('english.'), payload)

        def work(cur):
            if plugin_id == library_sessions.PLUGIN_ID and action == 'operation.finish' and not job and payload.get('stage') != 'reconciled':
                from .external_operations import finish_admitted
                current = load_context(cur, plugin_id, child_id)
                outcome = finish_admitted(cur, current, context, payload)
                if outcome is not None:
                    return outcome
            current = active_context(cur, plugin_id, child_id)
            assert_fences(current, context)
            task_id = None
            if job:
                task_id = self._job_access(cur, current, context, action, payload)
            if action.startswith('library.'):
                require(plugin_id == library_sessions.PLUGIN_ID and action in library_sessions.ACTIONS,
                        403, '图书馆会话能力不适用于此操作。', 'plugin_capability_denied')
                for capability in ('plugin.credentials', 'plugin.private-state'):
                    self._capability(current, capability)
                    require(capability in context.get('capabilities', []), 403, '请求未获图书馆会话能力。', 'plugin_capability_denied')
                return library_sessions.handle(cur, current, context, action, payload, self.vault)
            if plugin_id == library_sessions.PLUGIN_ID:
                collection = payload.get('collection')
                require(not action.startswith('session.') and not (action.startswith('private.')
                        and isinstance(collection, str) and collection in library_sessions.RESERVED_COLLECTIONS),
                        403, '图书馆登录状态由宿主管理。', 'plugin_capability_denied')
            if action.startswith('autoBooking.'):
                require(plugin_id == 'mison-booking', 403, '此插件不能自动约课。', 'plugin_capability_denied')
                for capability in ('plugin.private-state', 'plugin.credentials', 'plugin.jobs.schedule', 'plugin.external-operations'):
                    self._capability(current, capability)
                from . import auto_booking
                return auto_booking.handle(cur, current, context, action, payload, vault=self.vault)
            require(action in ('actor.info', 'private.get', 'private.put', 'private.delete',
                               'credential.get', 'session.get', 'session.begin', 'session.finish', 'session.fail', 'session.disconnect', 'session.invalidate', 'operation.begin', 'operation.mark-dispatch',
                               'operation.stage', 'operation.finish', 'operation.get', 'operation.list', 'operation.check-dispatch', 'operation.find-order',
                               'operation.close-member', 'operation.order-status',
                               'courseSync.get', 'courseSync.check', 'courseSync.preview', 'courseSync.save', 'courseSync.run', 'courseSync.purge'),
                    400, '插件Bridge动作不存在。', 'plugin_bridge_action_unavailable')
            if action == 'actor.info':
                cur.execute('SELECT owner_id FROM lele.children WHERE id=%s', (child_id,))
                return {'ok': True, 'data': {'role': 'owner' if row_dict(cur)['owner_id'] == actor_id else 'member'}}
            if action.startswith('courseSync.'):
                require(plugin_id == 'mison-booking', 403, '此插件不能同步课程。', 'plugin_capability_denied')
                self._capability(current, 'plugin.private-state')
                self._capability(current, 'plugin.credentials')
                if not job:
                    cur.execute("SELECT 1 FROM lele.memberships m JOIN lele.users u ON u.id=m.user_id WHERE m.child_id=%s AND m.user_id=%s AND u.status='active'", (child_id, actor_id))
                    require(cur.fetchone() is not None, 403, '当前用户无权同步该儿童的课程。', 'OWNER_REQUIRED')
                from lele_growth.course_sync_host import handle as sync_courses
                return sync_courses(self.service, cur, current, context, action, payload)
            if action.startswith('session.'):
                self._capability(current, 'plugin.credentials')
                self._capability(current, 'plugin.private-state')
                from . import login_sessions
                if plugin_id == 'mison-booking' and action in ('session.disconnect', 'session.finish'):
                    from .auto_booking import disconnect
                    disconnect(cur, current)
                before = private_store.get(cur, current, 'login-session', 'current') if action in ('session.disconnect', 'session.finish') and plugin_id == 'mison-booking' else None
                result = login_sessions.handle(cur, current, context, action, payload, self.vault)
                if plugin_id == 'mison-booking' and action == 'session.disconnect':
                    from lele_growth.course_sync_host import purge_saved
                    purge_saved(self.service, cur, child_id, actor_id)
                elif plugin_id == 'mison-booking' and action == 'session.finish':
                    after = private_store.get(cur, current, 'login-session', 'current')
                    old_account = (before or {}).get('payload', {}).get('userid') if before else None
                    new_account = (after or {}).get('payload', {}).get('userid') if after else None
                    if old_account and old_account != new_account:
                        from lele_growth.course_sync_host import purge_saved
                        purge_saved(self.service, cur, child_id, actor_id, old_account)
                return result
            if action == 'private.get':
                self._capability(current, 'plugin.private-state')
                require(payload.get('collection') not in ('auto-booking', 'auto-booking-log'), 403, '自动约课状态由宿主管理。', 'plugin_capability_denied')
                include_expired = payload.get('includeExpired', False)
                require(type(include_expired) is bool, 400, 'includeExpired必须为布尔值。', 'VALIDATION_ERROR')
                return {'ok': True, 'data': {'record': private_store.get(cur, current, payload.get('collection'),
                                                                       payload.get('recordId'), include_expired=include_expired)}}
            if action == 'private.put':
                self._capability(current, 'plugin.private-state')
                require(payload.get('collection') not in ('auto-booking', 'auto-booking-log'), 403, '自动约课状态由宿主管理。', 'plugin_capability_denied')
                expires_at = None
                if payload.get('expiresAt') is not None:
                    try: expires_at = datetime.fromisoformat(payload['expiresAt'])
                    except (TypeError, ValueError): require(False, 400, '私有记录有效期不正确。', 'VALIDATION_ERROR')
                    require(expires_at.tzinfo is not None and expires_at > datetime.now(timezone.utc), 400, '私有记录已过期。', 'DRAFT_EXPIRED')
                return {'ok': True, 'data': {'record': private_store.put(cur, current, payload.get('collection'), payload.get('recordId'),
                                                                                payload.get('payload'), expected_revision=payload.get('expectedRevision'), expires_at=expires_at)}}
            if action == 'private.delete':
                self._capability(current, 'plugin.private-state')
                require(payload.get('collection') not in ('auto-booking', 'auto-booking-log'), 403, '自动约课状态由宿主管理。', 'plugin_capability_denied')
                return {'ok': True, 'data': private_store.delete(cur, current, payload.get('collection'), payload.get('recordId'),
                                                                 expected_revision=payload.get('expectedRevision', 0))}
            if action == 'credential.get':
                self._capability(current, 'plugin.credentials')
                from . import credential_vault
                return {'ok': True, 'data': {'token': credential_vault.token(cur, current, payload.get('credentialId'), self._vault_available(self.vault))}}
            operation_context = context
            if task_id == 'auto-booking':
                from .auto_booking import operation_context as admitted_context
                operation_context = admitted_context(cur, current, context, action, payload)
            return self._operation(cur, current, operation_context, action, payload)
        return self.service.transaction(work)

    def _english(self, context, action, payload):
        from lele_growth.english_learning import dictionary, domain, generation

        actor = context.get('actorId')
        job_id = context.get('jobId')
        is_job = job_id is not None
        require((is_job and actor is None and action == 'generate') or
                (not is_job and isinstance(actor, str) and action != 'generate'),
                403, '学习任务无权执行该操作。', 'plugin_capability_denied')
        settings = action in {'settings', 'settings-save', 'settings-test'}
        needed = {'plugin.private-state'}
        if settings or is_job:
            needed.add('plugin.credentials')
        if is_job:
            needed.add('plugin.jobs.schedule')
            try:
                job_id = str(uuid.UUID(job_id))
            except (ValueError, TypeError, AttributeError):
                require(False, 403, '学习任务身份不正确。', 'plugin_job_revoked')
            require(type(context.get('jobAttempt')) is int and context['jobAttempt'] > 0,
                    403, '学习任务身份不正确。', 'plugin_job_revoked')

        def transact(callback):
            def work(cur):
                current = active_context(cur, 'english-learning', context['childId'])
                assert_fences(current, context)
                require(time.time() < context.get('expiresAt', 0) and current['version'] == context.get('version'),
                        403, '学习操作已到期。', 'plugin_context_revoked')
                require(needed <= set(current['capabilities']) and needed <= set(context.get('capabilities', [])),
                        403, '插件未获学习操作能力。', 'plugin_capability_denied')
                if is_job:
                    cur.execute("""SELECT 1 FROM lele.plugin_jobs WHERE id=%s AND plugin_id=%s AND child_id=%s
                        AND task_id='generate-learning' AND status='running' AND NOT cancel_requested
                        AND lease_until>now() AND attempt=%s AND generation=%s AND config_revision=%s
                        AND release_epoch=%s AND release_id=%s FOR SHARE""",
                        (job_id, current['plugin_id'], current['child_id'], context['jobAttempt'],
                         current['generation'], current['configRevision'], current['releaseEpoch'], current['releaseId']))
                    require(cur.fetchone() is not None, 409, '生成任务已失效。', 'plugin_job_revoked')
                else:
                    dictionary.require_parent(cur, current['child_id'], actor)
                current['canConfigure'] = actor == current['owner_id']
                current['actorId'] = actor
                require(not settings or current['canConfigure'], 403, '仅负责人可以配置模型。', 'OWNER_REQUIRED')
                result = callback(cur, current)
                if action == 'library':
                    result['canConfigure'] = current['canConfigure']
                return result
            return self.service.transaction(work)

        if action == 'wordbook-detail':
            result = dictionary.detail(transact, payload)
        elif settings or is_job:
            result = generation.handle(transact, action, payload, self.service, self.vault)
        else:
            result = domain.handle(transact, action, payload)
        return {'ok': True, 'data': result}

    @staticmethod
    def _job_access(cur, current, context, action, payload=None):
        # Runtime signature and active invocation admission are checked before
        # this bridge. Recheck the live DB lease/attempt in the write transaction.
        is_library = current['plugin_id'] == library_sessions.PLUGIN_ID
        require((is_library or current['plugin_id'] == 'mison-booking')
            and {'plugin.jobs.schedule', 'plugin.credentials', 'plugin.private-state'} <= set(context.get('capabilities', [])),
            403, '后台任务不能执行此动作。', 'plugin_capability_denied')
        try:
            job_id = str(uuid.UUID(context['jobId']))
        except (ValueError, TypeError, AttributeError):
            require(False, 403, '后台任务身份不正确。', 'plugin_job_revoked')
        attempt = context.get('jobAttempt')
        require(type(attempt) is int and attempt > 0, 403, '后台任务身份不正确。', 'plugin_job_revoked')
        cur.execute("""SELECT task_id FROM lele.plugin_jobs WHERE id=%s AND plugin_id=%s AND child_id=%s
AND task_id=ANY(%s) AND status='running' AND NOT cancel_requested AND lease_until>now()
AND attempt=%s AND generation=%s AND config_revision=%s AND release_epoch=%s AND release_id=%s FOR SHARE""",
            (job_id, current['plugin_id'], current['child_id'], ['renew-session'] if is_library else ['sync-courses', 'auto-booking'], attempt, current['generation'],
             current['configRevision'], current['releaseEpoch'], current['releaseId']))
        row = cur.fetchone()
        require(row is not None, 409, '后台任务租约或运行资格已失效。', 'plugin_job_revoked')
        task_id = row[0]
        if is_library:
            allowed = action in library_sessions.JOB_ACTIONS
        elif task_id == 'sync-courses':
            allowed = action in ('session.get', 'session.invalidate', 'courseSync.get', 'courseSync.run',
                                  'autoBooking.cleanup-logs')
        else:
            allowed = (action in ('session.get', 'session.invalidate', 'autoBooking.get', 'autoBooking.begin', 'autoBooking.snapshot-save',
                                   'autoBooking.snapshot', 'autoBooking.snapshot-stage', 'autoBooking.snapshot-day',
                                   'autoBooking.guard', 'autoBooking.read-guard', 'autoBooking.prepare', 'autoBooking.checkpoint', 'autoBooking.finish',
                                   'autoBooking.outcome', 'autoBooking.release', 'autoBooking.observe',
                                   'autoBooking.notification-claim', 'autoBooking.notification-finish', 'operation.begin', 'operation.mark-dispatch',
                                   'operation.finish', 'operation.get')
                       or action in ('private.get', 'private.put') and (payload or {}).get('collection') == 'auto-booking-draft')
            require('plugin.external-operations' in context.get('capabilities', []), 403, '任务未获得预约能力。', 'plugin_capability_denied')
        require(allowed, 403, '后台任务不能执行此动作。', 'plugin_capability_denied')
        return task_id

    @staticmethod
    def _capability(current, capability):
        require(capability in current['capabilities'], 403, '插件未获此能力。', 'plugin_capability_denied')

    def _operation(self, cur, current, context, action, payload):
        self._capability(current, 'plugin.external-operations')
        from . import external_operations
        auto_state = None
        closes_tracking = (action == 'operation.finish' and payload.get('state') == 'cancelled'
                           or action == 'operation.get' and payload.get('settleCancelled') is True)
        if (current['plugin_id'] == 'mison-booking' and closes_tracking
                and context.get('actorId') and not context.get('jobId')):
            from . import auto_booking
            # Match the job's lock order: automatic booking state before the
            # external operation. Finish both records in this transaction.
            auto_state = auto_booking.load(cur, current)
        result = external_operations.handle(cur, current, context, action, payload)
        data = result['data']
        operation = data if action == 'operation.get' else data.get('operation', {})
        if auto_state is not None:
            key, record, state, _ = auto_state
            auto_booking.close_cancelled_operation(cur, current, key, record, state, operation)
        if (current['plugin_id'] == 'mison-booking' and action == 'operation.finish'
                and operation.get('kind') == 'cancel' and operation.get('state') == 'succeeded'):
            details = operation.get('canonicalRequest', {}).get('details', {})
            if isinstance(details.get('courseSync'), dict):
                from lele_growth.course_sync_host import confirmed_cancel
                confirmed_cancel(self.service, cur, current, context, details['courseSync'])
        return result
