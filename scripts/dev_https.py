"""Opt-in HTTPS for the local parent app. Never install a trust anchor on the host."""
from __future__ import annotations

import datetime as dt
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import signal
import ssl
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / 'data' / 'development'
TLS = RUNTIME / 'https'
ENABLED = TLS / 'enabled'
PID = TLS / 'parent.pid'
PORT = 18443
LAN = tuple(map(ipaddress.ip_network, ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')))


def lan_address(host):
    try:
        address = ipaddress.IPv4Address(host)
        if any(address in network for network in LAN):
            return address
    except ValueError:
        pass
    raise RuntimeError('未找到可用的局域网 IPv4 地址。请先连接本地 Wi-Fi。')


def issue(folder, address):
    """Sign one IP-only server certificate. Only the leaf private key is persisted."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization as fmt
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

    now = dt.datetime.now(dt.timezone.utc)
    issuer = ec.generate_private_key(ec.SECP256R1())
    server = ec.generate_private_key(ec.SECP256R1())
    key_id = x509.SubjectKeyIdentifier.from_public_key(issuer.public_key())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'Lele iPad Test ' + key_id.digest[:4].hex().upper())])
    base = (x509.CertificateBuilder().issuer_name(name)
            .not_valid_before(now - dt.timedelta(minutes=10))
            .not_valid_after(now + dt.timedelta(days=90)))
    root = (base.subject_name(name).serial_number(x509.random_serial_number())
            .public_key(issuer.public_key())
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), True)
            .add_extension(x509.KeyUsage(False, False, False, False, False, True, True, False, False), True)
            .add_extension(key_id, False)
            .sign(issuer, hashes.SHA256()))
    leaf = (base.subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, str(address))]))
            .serial_number(x509.random_serial_number()).public_key(server.public_key())
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), True)
            .add_extension(x509.KeyUsage(True, False, False, False, False, False, False, False, False), True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(address)]), False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(key_id), False)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(server.public_key()), False)
            .sign(issuer, hashes.SHA256()))
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    folder.chmod(0o700)
    (folder / 'public').mkdir(mode=0o700, exist_ok=True)
    for filename, data in (
        ('server.key', server.private_bytes(fmt.Encoding.PEM, fmt.PrivateFormat.PKCS8, fmt.NoEncryption())),
        ('server.pem', leaf.public_bytes(fmt.Encoding.PEM)),
        ('public/Lele-iPad.cer', root.public_bytes(fmt.Encoding.DER)),
    ):
        target = folder / filename
        with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as output:
            output.write(data)
        Path(output.name).replace(target)


def make_app(config, address):
    from fastapi.responses import Response
    from lele_growth.accounts_app import create_app

    app = create_app(config, 'parent', secure_cookies=True)
    settings = app.state.service.config
    if settings['environment'] != 'development':
        raise RuntimeError('仅允许本机 development 配置。')
    host = f'{address}:{PORT}'
    origin = 'https://' + host
    # Scope the new trusted origin to this listener. The HTTP and admin services stay unchanged.
    settings['parent_trusted_origins'] = [origin]

    @app.middleware('http')
    async def local_only(request, call_next):
        if (request.headers.get('host') != host or request.headers.get('origin', origin) != origin
                or not request.client or not any(ipaddress.ip_address(request.client.host) in net for net in LAN)):
            return Response(status_code=403)
        return await call_next(request)

    return app


def healthy(address, root):
    try:
        context = ssl.create_default_context(cadata=root)
        client = http.client.HTTPSConnection(str(address), PORT, timeout=2, context=context)
        try:
            client.request('GET', '/api/health')
            result = json.load(client.getresponse())
            return result.get('environment') == 'development' and result.get('databaseReady') is True
        finally:
            client.close()
    except (OSError, http.client.HTTPException, ValueError):
        return False


def status():
    if not ENABLED.is_file():
        return None
    address = lan_address(ENABLED.read_text().strip())
    certificate = TLS / str(address) / 'public' / 'Lele-iPad.cer'
    if not certificate.is_file():
        return dict(url=f'https://{address}:{PORT}', ready=False)
    root = certificate.read_bytes()
    return dict(url=f'https://{address}:{PORT}', ready=healthy(address, root),
                certificate=str(certificate), sha256=hashlib.sha256(root).hexdigest().upper())


def stop(*, disable=False):
    if PID.exists():
        pid = int(PID.read_text())
        cmd = subprocess.run(['ps', '-p', str(pid), '-o', 'command='], capture_output=True, text=True)
        if pid > 1 and f'{Path(__file__).resolve()} serve ' in cmd.stdout:
            try:
                os.kill(pid, signal.SIGTERM)
                for _ in range(60):
                    time.sleep(.05)
                    os.kill(pid, 0)
                raise RuntimeError('本地 HTTPS 尚未退出。')
            except ProcessLookupError:
                pass
        PID.unlink(missing_ok=True)
    if disable:
        ENABLED.unlink(missing_ok=True)


def start(host):
    from cryptography import x509

    address = lan_address(host)
    TLS.mkdir(mode=0o700, exist_ok=True)
    folder = TLS / str(address)
    certificate = folder / 'public' / 'Lele-iPad.cer'
    if ENABLED.is_file() and ENABLED.read_text().strip() != str(address):
        stop(disable=True)
    if not all(path.is_file() for path in (certificate, folder / 'server.key', folder / 'server.pem')) or (
            x509.load_der_x509_certificate(certificate.read_bytes()).not_valid_after_utc <= dt.datetime.now(dt.timezone.utc)):
        stop()
        issue(folder, address)
    root = certificate.read_bytes()
    if not healthy(address, root):
        environment = {**os.environ, 'PYTHONPATH': str(ROOT / 'backend'),
                       'LELE_PLUGIN_ROOT': str(RUNTIME / 'plugin-runtime'),
                       'LELE_PLUGIN_SOCKET_ROOT': str(RUNTIME / 'plugin-sockets')}
        with (TLS / 'parent.log').open('ab') as log:
            process = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), 'serve', str(address)],
                                       env=environment, cwd=ROOT, stdout=log, stderr=log, start_new_session=True)
        for _ in range(80):
            if process.poll() is not None:
                raise RuntimeError('HTTPS 启动失败，请检查 data/development/https/parent.log。')
            if healthy(address, root):
                break
            time.sleep(.1)
        else:
            process.terminate()
            raise RuntimeError('本地 HTTPS 健康检查未通过。')
        PID.write_text(str(process.pid))
    ENABLED.write_text(str(address))
    print(json.dumps(status(), ensure_ascii=False))


if __name__ == '__main__' and sys.argv[1:2] == ['serve']:
    import uvicorn

    address = lan_address(sys.argv[2])
    folder = TLS / str(address)
    uvicorn.run(make_app(RUNTIME / 'config.json', address), host=str(address), port=PORT,
                ssl_certfile=str(folder / 'server.pem'), ssl_keyfile=str(folder / 'server.key'),
                proxy_headers=False, access_log=False)
