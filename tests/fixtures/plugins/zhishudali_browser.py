"""Install the exact development package in an isolated browser-test database."""

import base64
import json
import os
import secrets
import sys
import uuid
from pathlib import Path

import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb

from lele_growth.child_service import ChildService, PASSWORDS, initialize, load_config, password_value
from lele_growth.maintenance import initialize_plugin_platform
from lele_growth.plugins import library_sessions
from lele_growth.plugins.catalog import register_release
from lele_growth.plugins.deployment import inspect_package, prepare_release
from lele_growth.plugins.policy import active_context


def main():
    source = Path(os.environ['LELE_TEST_CONFIG'])
    base = load_config(source)
    assert base['environment'] == 'development' and base['database']['dbname'].startswith('lele_test')
    folder = Path(sys.argv[1]).resolve()
    assert folder.is_dir() and folder.name.startswith('zhishudali-qa-')
    database = 'lele_test_zhishudali_ui_' + uuid.uuid4().hex[:8]
    with psycopg.connect(**{**base['_connect'], 'dbname': 'postgres'}, autocommit=True) as conn:
        conn.execute(sql.SQL('CREATE DATABASE {}').format(sql.Identifier(database)))
    config = json.loads(source.read_text())
    config['database']['dbname'] = database
    config['parent_origin'] = f'http://127.0.0.1:{int(sys.argv[3])}'
    config['admin_origin'] = f'http://127.0.0.1:{int(sys.argv[4])}'
    config['object_storage'] = {'provider': 'test-filesystem', 'root': str(folder / 'objects')}
    path = folder / 'config.json'
    path.write_text(json.dumps(config))
    path.chmod(0o600)
    initialize(path)
    service = ChildService(path)
    initialize_plugin_platform(service)
    password = json.load(sys.stdin)['password']
    owner = str(uuid.uuid4())

    def add_user(cur):
        cur.execute('''INSERT INTO lele.users(id,login_name,nickname,password_hash,role,status,must_change_password)
VALUES(%s,'zhifamily','验收家长',%s,'parent','active',false)''', (owner, PASSWORDS.hash(password_value(password))))

    service.transaction(add_user)
    origin = config['parent_origin']
    session = service.request('POST', 'auth/login', {'loginName': 'zhifamily', 'password': password}, None, None, origin, 'parent', '127.0.0.1')
    child = service.request('POST', 'children', {'name': '验收儿童', 'gender': 'boy', 'requestId': str(uuid.uuid4())},
                            session['_cookie'], session['csrfToken'], origin, 'parent', '127.0.0.1')['child']
    info = inspect_package(Path(sys.argv[2]))
    assert info['manifest']['id'] == 'zhishudali'
    prepare_release(info, folder / 'runtime')

    def publish(cur):
        release = register_release(cur, info['manifest'], artifact_sha256=info['sha256'], source_commit=info['descriptor']['sourceCommit'],
                                   config_schema=info['configSchema'], activate=True)
        cur.execute("UPDATE lele.plugin_catalog SET publication_status='published' WHERE id='zhishudali'")
        cur.execute("INSERT INTO lele.child_plugins(child_id,plugin_id,installed,enabled) VALUES(%s,'zhishudali',true,true)", (child['id'],))
        cur.execute("INSERT INTO lele.child_plugin_configs(child_id,plugin_id,config) VALUES(%s,'zhishudali',%s)", (child['id'], Jsonb({})))
        library_sessions.configure(cur, active_context(cur, 'zhishudali', child['id']), {'readerId': '881', 'openid': 'fixture-browser-openid'})
        return release['release_id']

    release = service.transaction(publish)
    key = folder / 'vault'
    key.write_text('qa:' + base64.urlsafe_b64encode(secrets.token_bytes(32)).decode())
    key.chmod(0o600)
    print(json.dumps({'childId': child['id'], 'releaseId': release, 'db': database}))


if __name__ == '__main__':
    main()
