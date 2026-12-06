"""Host-only generated media. Store before the job's final fenced transaction;
attach and persist the returned URL together inside that transaction.
"""
from __future__ import annotations

from contextlib import closing
from dataclasses import dataclass
import hashlib
import io
import re
from uuid import UUID, uuid5
import wave

from psycopg.types.json import Jsonb

from lele_growth.child_service import require
from lele_growth.media_types import ASSET_ID, inspect_image
from lele_growth.plugins.policy import active_context, assert_fences, catalog_row
from lele_growth.storage import StoreError

PLUGIN = 'english-learning'
# The slash cannot be named by the private-record bridge's namespace validator.
COLLECTION = '/host/generated-media'
SCOPE = 'child_id=%s AND plugin_id=%s AND collection=%s AND record_id=%s'
MAX_BYTES = 8 * 1024 * 1024
MAX_SECONDS = 120
EXTENSIONS = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
              'audio/mpeg': 'mp3', 'audio/wav': 'wav'}


@dataclass(frozen=True)
class Speech:
    content: bytes
    mime: str
    sha256: str
    duration_ms: int


def valid_audio(condition):
    require(condition, 400, '语音内容或时长不正确，请使用有效的 MP3 或 PCM WAV。', 'english_invalid_audio')


def speech_file(content, mime):
    if mime == 'audio/wav':
        valid_audio(content[:4] == b'RIFF' and content[8:12] == b'WAVE'
                    and int.from_bytes(content[4:8], 'little') == len(content) - 8)
        try:
            with wave.open(io.BytesIO(content)) as wav:
                channels, width, rate, frames, compression, _ = wav.getparams()
                valid_audio(compression == 'NONE' and channels in (1, 2) and width in (1, 2, 3, 4)
                            and 8000 <= rate <= 96000 and 0 < frames <= MAX_SECONDS * rate)
                valid_audio(len(wav.readframes(frames)) == frames * channels * width)
        except (ValueError, EOFError, wave.Error):
            valid_audio(False)
    else:
        valid_audio(mime == 'audio/mpeg' and
                    (content.startswith(b'ID3') or content[:1] == b'\xff' and len(content) >= 4 and content[1] & 0xe0 == 0xe0))
        import miniaudio
        try:
            info = miniaudio.mp3_get_info(content)
            valid_audio(info.nchannels in (1, 2) and 8000 <= info.sample_rate <= 48000
                        and 0 < info.duration <= MAX_SECONDS)
            rate = info.sample_rate
            frames = 0
            with closing(miniaudio.stream_memory(content, nchannels=1, sample_rate=rate, frames_to_read=4096)) as chunks:
                for samples in chunks:
                    frames += len(samples)
                    valid_audio(frames <= MAX_SECONDS * rate)
            valid_audio(frames > 0 and frames == info.num_frames)
        except (miniaudio.MiniaudioError, ValueError, ZeroDivisionError):
            valid_audio(False)
    return Speech(content, mime, hashlib.sha256(content).hexdigest(), max(1, round(frames * 1000 / rate)))


def asset_url(child_id, asset_id):
    return f'/api/children/{child_id}/plugins/{PLUGIN}/assets/{asset_id}'


def object_key(objects, child_id, kind, sha, mime):
    # Derive and compare the scoped key again at read/delete time. A metadata
    # record or config drift must never redirect I/O to a gift or another child.
    require(objects.config, 503, '英语媒体存储尚未配置。')
    require(isinstance(child_id, str) and ASSET_ID.fullmatch(child_id)
            and isinstance(sha, str) and re.fullmatch(r'[0-9a-f]{64}', sha)
            and mime in EXTENSIONS and kind == ('image' if mime.startswith('image/') else 'speech'),
            400, '英语媒体标识不正确。')
    prefix = objects.config.get('prefix', 'test')
    return f'{prefix}/children/{child_id}/{PLUGIN}/{kind}/{sha}.{EXTENSIONS[mime]}'


def checked_key(objects, child_id, metadata):
    key = object_key(objects, child_id, metadata['kind'], metadata['sha256'], metadata['mime'])
    require(metadata['childId'] == child_id and metadata['objectKey'] == key, 409, '英语媒体存储位置有变更。')
    return key


def inspect_generated(kind, content, mime):
    require(isinstance(content, bytes) and 0 < len(content) <= MAX_BYTES, 400, '英语媒体文件大小不正确。')
    require(isinstance(mime, str) and kind in ('image', 'speech', 'audio'), 400, '英语媒体类型不正确。')
    if kind == 'image':
        file = inspect_image(content, mime, max_bytes=MAX_BYTES)
        return kind, file, {'width': file.width, 'height': file.height}
    file = speech_file(content, mime)
    return 'speech', file, {'durationMs': file.duration_ms}


def store_generated(service, child_id, kind, bytes, mime):
    """Return JSON metadata only after verified private storage. Safe to retry by digest."""
    kind, file, detail = inspect_generated(kind, bytes, mime)
    objects = service.media.objects
    key = object_key(objects, child_id, kind, file.sha256, file.mime)
    asset_id = str(uuid5(UUID(child_id), PLUGIN + ':' + file.sha256))
    metadata = dict(id=asset_id, childId=child_id, kind=kind, sha256=file.sha256,
                    mime=file.mime, byteSize=len(file.content), objectKey=key, **detail)
    scope = (child_id, PLUGIN, COLLECTION, asset_id)

    def reserve(cur):
        active_context(cur, PLUGIN, child_id)
        cur.execute("""INSERT INTO lele.plugin_private_records(child_id,plugin_id,collection,record_id,payload)
            VALUES(%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
                    (*scope, Jsonb({'state': 'uploading', 'file': metadata})))
        if cur.rowcount:
            return 'new'
        cur.execute(f'UPDATE lele.plugin_private_records SET updated_at=now() WHERE {SCOPE} RETURNING payload', scope)
        row = cur.fetchone()[0]
        require(row['file'] == metadata and row['state'] != 'deleting', 409, '英语媒体正在清理或位置已改变。')
        return row['state']

    state = service.transaction(reserve)
    # Reconcile an interrupted PUT against the bytes already stored, including
    # a lost success acknowledgement. A same-digest retry can repair corruption.
    stored = False
    if state != 'new':
        try:
            stored = objects.get(key, file.sha256, max_bytes=len(file.content)) == file.content
        except StoreError:
            pass
    if not stored:
        objects.put(key, file, max_bytes=len(file.content))
    if state in ('new', 'uploading'):

        def verified(cur):
            cur.execute(f"""UPDATE lele.plugin_private_records
                SET payload=jsonb_set(payload,'{{state}}','"staged"'),updated_at=now()
                WHERE {SCOPE} AND payload->'file'=%s AND payload->>'state'='uploading'""", (*scope, Jsonb(metadata)))
            if not cur.rowcount:  # another verified writer may already have attached
                cur.execute(f'SELECT payload FROM lele.plugin_private_records WHERE {SCOPE}', scope)
                row = cur.fetchone()
                require(row and row[0]['file'] == metadata and row[0]['state'] in ('staged', 'attached'),
                        409, '英语媒体暂存状态已改变。')
        service.transaction(verified)
    return metadata


def attach_generated(cur, current, metadata):
    """The caller fences the job/item version and writes its URL using this same cursor."""
    require(current.get('plugin_id') == PLUGIN and isinstance(metadata, dict)
            and current.get('child_id') == metadata.get('childId'), 403, '英语媒体不属于当前应用或孩子。')
    child_id = current['child_id']
    assert_fences(active_context(cur, PLUGIN, child_id), current)
    asset_id = metadata.get('id')
    require(isinstance(asset_id, str) and ASSET_ID.fullmatch(asset_id), 400, '英语媒体标识不正确。')
    cur.execute(f"""UPDATE lele.plugin_private_records
        SET payload=jsonb_set(payload,'{{state}}','"attached"'),updated_at=now()
        WHERE {SCOPE} AND payload->'file'=%s AND payload->>'state' IN ('staged','attached')""",
                (child_id, PLUGIN, COLLECTION, asset_id, Jsonb(metadata)))
    require(cur.rowcount == 1, 409, '英语媒体尚未就绪或已被清理。')
    return asset_url(child_id, asset_id)


def read_generated(service, child_id, asset_id, token):
    def authorize(cur):
        user = service.authenticate(cur, token, 'parent')
        require(user[4] == 'active' and not user[5], 403, '此账号暂不能访问学习媒体。')
        catalog_row(cur, PLUGIN)
        service.access(cur, user, child_id)
        active_context(cur, PLUGIN, child_id)
        cur.execute(f"""SELECT payload->'file' FROM lele.plugin_private_records
            WHERE {SCOPE} AND payload->>'state'='attached'""", (child_id, PLUGIN, COLLECTION, asset_id))
        row = cur.fetchone()
        require(row, 404, '学习媒体不存在。')
        return row[0]

    metadata = service.transaction(authorize)
    objects = service.media.objects
    key = checked_key(objects, child_id, metadata)
    content = objects.get(key, metadata['sha256'], max_bytes=min(metadata['byteSize'], MAX_BYTES))
    require(len(content) == metadata['byteSize'], 503, '学习媒体长度不一致。')
    require(service.transaction(authorize) == metadata, 409, '学习媒体状态已改变。')
    return content, metadata['mime']


def cleanup_generated(service, *, apply):
    """Called under the host cleanup-session lock; never list the bucket.

    Keep a full day for a writer to finish/retry. Attached versions remain as
    long as any card, job, replay, or frozen learning record still refers to them.
    An interrupted physical delete is retried from its committed tombstone.
    """
    old = "(updated_at < now()-interval '24 hours' OR payload->>'state'='deleting')"

    def children(cur):
        cur.execute("SELECT to_regclass('lele.plugin_private_records')")
        if cur.fetchone()[0] is None:  # core-only / pre-private-record installations
            return []
        cur.execute(f"""SELECT DISTINCT child_id FROM lele.plugin_private_records
            WHERE plugin_id=%s AND collection=%s AND {old} ORDER BY child_id""", (PLUGIN, COLLECTION))
        return [row[0] for row in cur]

    def reserve(cur, child_id):
        # All English record writers acquire this row in active_context. Cleanup
        # must also work after disable, uninstall, archive or soft deletion.
        cur.execute('SELECT id FROM lele.children WHERE id=%s FOR UPDATE', (child_id,))
        cur.execute(f"""SELECT record_id,payload->'file' FROM lele.plugin_private_records
            WHERE child_id=%s AND plugin_id=%s AND collection=%s AND {old} FOR UPDATE""",
                    (child_id, PLUGIN, COLLECTION))
        candidates = cur.fetchall()
        if not candidates:
            return []
        by_reference = {}
        for asset_id, metadata in candidates:
            key = checked_key(service.media.objects, child_id, metadata)
            for ref in (asset_id, asset_url(child_id, asset_id), key, metadata['sha256']):
                by_reference[ref] = asset_id
        # Find exact scalar values at any depth, including embedded copies in
        # snapshots and staged metadata inside a worker checkpoint.
        cur.execute("""WITH docs(doc) AS (
            SELECT payload FROM lele.plugin_private_records WHERE child_id=%(child)s AND plugin_id=%(plugin)s
                AND collection<>%(ledger)s AND (expires_at IS NULL OR expires_at>now())
            UNION ALL SELECT payload FROM lele.child_plugin_records WHERE child_id=%(child)s AND plugin_id=%(plugin)s
            UNION ALL SELECT response FROM lele.plugin_operations WHERE child_id=%(child)s AND plugin_id=%(plugin)s
            UNION ALL SELECT result FROM lele.plugin_effects WHERE child_id=%(child)s AND plugin_id=%(plugin)s
            UNION ALL SELECT jsonb_build_array(payload,result) FROM lele.plugin_jobs WHERE child_id=%(child)s AND plugin_id=%(plugin)s
        ) SELECT DISTINCT value #>> '{}' FROM docs,
            LATERAL jsonb_path_query(doc, 'strict $.** ? (@.type() == "string")') AS value
            WHERE (value #>> '{}')=ANY(%(refs)s)""",
                    dict(child=child_id, plugin=PLUGIN, ledger=COLLECTION, refs=list(by_reference)))
        protected = {by_reference[ref] for (ref,) in cur}
        pending = [(asset_id, metadata['objectKey']) for asset_id, metadata in candidates if asset_id not in protected]
        if apply and pending:
            cur.execute("""UPDATE lele.plugin_private_records SET payload=jsonb_set(payload,'{state}','"deleting"')
                WHERE child_id=%s AND plugin_id=%s AND collection=%s AND record_id=ANY(%s)""",
                        (child_id, PLUGIN, COLLECTION, [asset_id for asset_id, _ in pending]))
        return pending

    count = 0
    for child_id in service.transaction(children):
        pending = service.transaction(lambda cur: reserve(cur, child_id))
        count += len(pending)
        if apply:
            for asset_id, key in pending:
                service.media.objects.delete(key)
                service.transaction(lambda cur: cur.execute(f"""DELETE FROM lele.plugin_private_records
                    WHERE {SCOPE} AND payload->>'state'='deleting'""", (child_id, PLUGIN, COLLECTION, asset_id)))
    return count
