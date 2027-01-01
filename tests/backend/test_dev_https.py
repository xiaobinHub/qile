"""Local TLS and parent isolation. Never use the installed certificate or live accounts."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.x509.oid import ExtendedKeyUsageOID
from fastapi.testclient import TestClient

from lele_growth.accounts_app import create_app
from scripts import dev_https


class LocalHttpsTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.ip = dev_https.lan_address('192.168.1.14')
        self.origin = f'https://{self.ip}:{dev_https.PORT}'
        self.config = self.folder / 'config.json'
        self.config.write_text(json.dumps({
            'environment': 'development',
            'database': {'host': '127.0.0.1', 'dbname': 'lele_test_tls', 'user': 'test',
                         'sslmode': 'disable', 'allow_unencrypted': True},
            'parent_origin': 'http://127.0.0.1:18787', 'admin_origin': 'http://127.0.0.1:18788',
        }))

    def test_only_lan_addresses(self):
        for invalid in ('0.0.0.0', '::1', '127.0.0.1', '169.254.2.1', '1.1.1.1', 'example.org', None):
            with self.subTest(invalid=invalid), self.assertRaises(RuntimeError):
                dev_https.lan_address(invalid)

    def test_ephemeral_ca_signs_one_host_and_only_leaf_key_is_saved(self):
        folder = self.folder / 'test'
        dev_https.issue(folder, self.ip)
        ca = x509.load_der_x509_certificate((folder / 'public/Lele-iPad.cer').read_bytes())
        leaf = x509.load_pem_x509_certificate((folder / 'server.pem').read_bytes())
        ca.verify_directly_issued_by(ca)
        leaf.verify_directly_issued_by(ca)
        self.assertEqual(ca.extensions.get_extension_for_class(x509.BasicConstraints).value.path_length, 0)
        self.assertFalse(leaf.extensions.get_extension_for_class(x509.BasicConstraints).value.ca)
        self.assertEqual(list(leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value),
                         [x509.IPAddress(self.ip)])
        self.assertEqual(list(leaf.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value),
                         [ExtendedKeyUsageOID.SERVER_AUTH])
        self.assertEqual({str(p.relative_to(folder)) for p in folder.rglob('*') if p.is_file()},
                         {'public/Lele-iPad.cer', 'server.pem', 'server.key'})
        key = folder / 'server.key'
        self.assertEqual(key.stat().st_mode & 0o777, 0o600)
        public = serialization.load_pem_private_key(key.read_bytes(), None).public_key()
        self.assertEqual(public, leaf.public_key())
        self.assertNotEqual(public, ca.public_key())

    def test_listener_is_restricted_and_does_not_authorize_existing_http_or_admin_apps(self):
        original = self.config.read_bytes()
        app = dev_https.make_app(self.config, self.ip)
        self.assertTrue(app.state.service.origin_trusted(self.origin, 'parent'))
        self.assertFalse(app.state.service.origin_trusted(self.origin, 'admin'))
        self.assertFalse(create_app(self.config).state.service.origin_trusted(self.origin, 'parent'))
        self.assertEqual(self.config.read_bytes(), original)
        with TestClient(app, base_url=self.origin, client=('192.168.1.25', 1234)) as client:
            self.assertEqual(client.get('/', headers={'host': 'other.invalid'}).status_code, 403)
            self.assertEqual(client.post('/api/auth/login', json={}, headers={
                'origin': 'http://127.0.0.1:18787'}).status_code, 403)
        with TestClient(app, base_url=self.origin, client=('203.0.113.42', 1234)) as client:
            self.assertEqual(client.get('/', headers={'x-forwarded-for': '192.168.1.25'}).status_code, 403)

    def test_https_uses_a_separate_secure_cookie_for_login_and_logout(self):
        app = dev_https.make_app(self.config, self.ip)
        with TestClient(app, base_url=self.origin, client=('192.168.1.25', 1234)) as client, \
                patch.object(app.state.service, 'request', side_effect=[{'_cookie': 'test'}, {'_clear_cookie': True}]) as request:
            client.cookies.set('lele_parent', 'http-session')
            for action, expected in [('login', None), ('logout', 'test')]:
                response = client.post('/api/auth/' + action, json={}, headers={'origin': self.origin})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(request.call_args.args[3], expected)
                cookie = response.headers['set-cookie']
                self.assertTrue(cookie.startswith('__Host-lele_parent='))
                for flag in ('Secure', 'HttpOnly', 'SameSite=strict', 'Path=/'):
                    self.assertIn(flag, cookie)
