"""Documented courseware reads. Raw student assets stay private to the worker."""
from .auth import AuthError
from .course_sync import courseware_ids
from .read_api import contracts, identifier, rows, text, invalid, schema, listed_booking_rows
from .read_store import memo, resume, continuation


def quota(client):
    contract = contracts(client)
    data = client.call('onevoneGetChangeCoursewareTimes', {'userid': client.userid, 'user1v1_id': contract['id']}).get('data')
    if not isinstance(data, dict) or any(type(data.get(k)) is not int or data[k] < 0 for k in ('leftTimes', 'allTimes')) or data['leftTimes'] > data['allTimes']:
        schema('美森未返回有效的课件预览额度。')
    return {'remaining': data['leftTimes'], 'total': data['allTimes']}


def dto(row):
    category = row.get('category') if isinstance(row.get('category'), dict) else {}
    return {'id': identifier(row.get('id')), 'title': text(row.get('title'), 300),
            'categoryName': text(row.get('category_name') or category.get('category_name'), 200),
            'learned': None, 'active': row.get('status') in (1, '1') and row.get('category_inactive') not in (True, 1, '1') and row.get('category_is_active', 1) in (1, '1'),
            'selectedElsewhere': row.get('choosed') in (1, '1'), 'previewAvailable': bool(row.get('student_file_url'))}


def remember(client, row):
    value = dto(row)
    memo.put(('courseware', *client.scope, value['id']), row)
    return value


def raw(client, course_id):
    value = memo.get(('courseware', *client.scope, identifier(course_id)))
    if not value: raise AuthError('QUERY_EXPIRED', '课件列表已过期，请重新选择课件。')
    return value


def categories(client):
    contract = contracts(client)
    key = ('categories', *client.scope, contract['id'])
    value = memo.get(key)
    if value is not None: return value
    data = client.call('getCoursewareCategoryTree', {'liveid': contract['liveId']}).get('data')
    if not isinstance(data, dict): schema()
    seen = set()
    def convert(nodes, depth=0):
        if depth > 12 or len(seen) > 4000: schema('课件分类过多。')
        result = []
        for row in rows(nodes):
            key = identifier(row.get('id'))
            if key in seen: schema('课件分类重复。')
            seen.add(key)
            result.append({'id': key, 'name': text(row.get('name'), 150), 'children': convert(row.get('children', []), depth + 1)})
        return result
    value = {'nodes': convert(data.get('tree'))}
    return memo.put(key, value)


def recommend(client, count):
    contract = contracts(client)
    data = client.call('getRecommendCourseware', {'user1v1_id': contract['id'], 'userid': client.userid, 'count': count}).get('data')
    if not isinstance(data, dict) or data.get('status') not in (0, 1): schema()
    result = [remember(client, row) for row in rows(data.get('list', []))]
    last = data.get('lastCourse')
    previous = dto(last) if isinstance(last, dict) and last.get('id') else None
    return result, ({k: previous[k] for k in ('id', 'title', 'categoryName')} if previous else None)


def leaf_categories(nodes):
    return {node['id'] for node in nodes if not node['children']} | set().union(
        *(leaf_categories(node['children']) for node in nodes))


def require_category(client, category_id):
    if category_id not in leaf_categories(categories(client)['nodes']):
        invalid('请选择有效的叶子分类。')


def catalog_page(client, category_id, page):
    return client.call('getCoursewareList', {'category_id': int(category_id), 'page': page, 'limit': 20,
                       'user1v1_id': contracts(client)['id'], 'splitPage': 1})


def live_booking_materials(client, lesson_id, cid):
    return rows(client.call('courseClassResource', {
        'lessonid': lesson_id, 'type': 'live', 'cid': cid,
    }).get('data'))


def booking_categories(client, booking, row):
    catalog = categories(client)
    allowed = leaf_categories(catalog['nodes'])
    current_id = booking['courseware']['id']
    materials = []
    try:
        materials = live_booking_materials(client, str(row['courseid']), booking['cid'])
    except AuthError as error:
        if error.code == 'RECONNECT_REQUIRED':
            raise
    found = {str(item.get('category_id')) for item in materials
             if current_id in courseware_ids(item.get('courseware_id'))}
    found &= allowed
    if not found:
        cached = memo.get(('courseware', *client.scope, current_id)) or {}
        known = str(cached.get('category_id'))
        if known in allowed:
            found.add(known)
    return {**catalog, 'currentCategoryId': next(iter(found)) if len(found) == 1 else None}


def learned_ids(client):
    contract = contracts(client)
    key = ('learned-courseware', *client.scope, contract['classId'])
    saved = memo.get(key)
    if saved is not None:
        return set(saved)
    learned = set()
    for page in range(1, 101):
        try:
            records, complete = listed_booking_rows(client, contract, 'completed', page)
        except AuthError as error:
            if error.code == 'RECONNECT_REQUIRED':
                raise
            break
        learned.update(course_id for row in records for course_id in courseware_ids(row.get('courseware_id')))
        if complete:
            memo.put(key, sorted(learned))
            return learned
        if not records:
            break
    memo.put(key, sorted(learned), 30)
    return learned


def query(client, params, draft):
    if set(params) - {'categoryId', 'draftId', 'slotStart', 'cursor', 'source'}: invalid()
    source = params.get('source', 'category')
    category_id = str(params.get('categoryId', ''))
    if source == 'category':
        require_category(client, category_id)
    elif source != 'unlearned': invalid()
    start = params.get('slotStart')
    if start not in {lesson['start'] for lesson in draft['lessons']}: invalid()
    conditions = {'category': category_id, 'source': source, 'draft': draft['id'], 'revision': draft['revision'], 'slot': start}
    taken = {lesson['courseware']['id'] for lesson in draft['lessons'] if lesson['start'] != start and lesson['courseware']}
    result = query_page(client, conditions, params.get('cursor'))
    for item in result['items']:
        item['selectedElsewhere'] = item['selectedElsewhere'] or item['id'] in taken
    return result


def query_booking(client, params, booking, reserved):
    if set(params) - {'categoryId', 'snapshotVersion', 'cursor'}: invalid()
    category_id = str(params.get('categoryId', ''))
    require_category(client, category_id)
    conditions = {'category': category_id, 'source': 'category', 'booking': booking['key'],
                  'version': booking['snapshotVersion'], 'contract': contracts(client)['id']}
    result = query_page(client, conditions, params.get('cursor'))
    learned = learned_ids(client)
    for item in result['items']:
        item['learned'] = True if item['id'] in learned else None
        item['selectedElsewhere'] = item['id'] in reserved
    return result


def query_page(client, conditions, cursor):
    state = resume(client, 'courseware', conditions, cursor)
    if conditions['source'] == 'unlearned':
        result = client.call('onevoneGetCancelCourseware', {'user1v1_id': contracts(client)['id'],
                             'userid': client.userid, 'page': state['page'], 'limit': 20})
    else:
        result = catalog_page(client, conditions['category'], state['page'])
    raw_items = rows(result.get('data'))
    items = [remember(client, {**row, '_page': state['page']}) for row in raw_items]
    count = result.get('count')
    complete = state['page'] * 20 >= count if type(count) is int else len(raw_items) < 20
    state['page'] += 1
    if state['page'] > 251: raise AuthError('QUERY_TOO_LARGE', '课件列表过大，请调整分类。')
    return {'items': items, 'nextCursor': None if complete else continuation(state)}


def validate_booking_choice(client, selected_id, reserved):
    if selected_id in reserved:
        raise AuthError('COURSEWARE_UNAVAILABLE', '该课件已用于待上课的预约，请重新选择。')
    cached = raw(client, selected_id)
    category_id, page = cached.get('category_id'), cached.get('_page')
    if not category_id or not page:
        raise AuthError('QUERY_EXPIRED', '课件列表已过期，请重新选择课件。')
    items = rows(catalog_page(client, identifier(category_id), page).get('data'))
    selected = next((dto(row) for row in items if str(row.get('id')) == selected_id), None)
    if not selected or not selected['active'] or not selected['title']:
        raise AuthError('COURSEWARE_UNAVAILABLE', '该课件已不可选择，请重新选择。')
    return selected
