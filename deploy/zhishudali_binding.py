"""Register a previously verified library reader binding from a private file."""

import argparse
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'backend'))

from lele_growth.child_service import ApiError, ChildService, require
from lele_growth.plugins import library_sessions, private_store
from lele_growth.plugins.policy import active_context


def configure(service, child_id, binding, *, apply=False):
    binding = library_sessions.validate_binding(binding)

    def work(cur):
        scope = active_context(cur, library_sessions.PLUGIN_ID, child_id, require_enabled=False)
        previous = private_store.get(cur, scope, library_sessions.BINDING, 'current')
        change = previous is None or previous['payload'].get('readerId') != binding['readerId']
        if apply and change:
            library_sessions.configure(cur, scope, binding)
        return {'childId': child_id, 'change': change, 'applied': bool(apply and change)}

    return service.transaction(work)


def main():
    parser = argparse.ArgumentParser(description='为知书达里登记已核实的读者 ID。')
    parser.add_argument('--config', required=True, type=Path)
    parser.add_argument('--child-id', required=True)
    parser.add_argument('--binding-file', required=True, type=Path)
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        path = args.binding_file
        require(path.is_file() and not path.is_symlink() and path.stat().st_mode & 0o077 == 0 and path.stat().st_size <= 2048,
                400, '请使用仅本人可读写的绑定 JSON 文件。')
        binding = json.loads(path.read_text())
        service = ChildService(args.config)
        if service.config['environment'] == 'production':
            from lele_growth.production_maintenance import production_service
            service = production_service(args.config)
        print(json.dumps(configure(service, args.child_id, binding, apply=args.apply), ensure_ascii=False))
    except ApiError as error:
        parser.exit(1, error.error + '\n')
    except (OSError, ValueError):
        parser.exit(1, '无法读取绑定文件或目标设置。\n')


if __name__ == '__main__':
    main()
