"""Actual plugin routes + private DB bridge; synthetic Mison transport only."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from copy import deepcopy
from datetime import timedelta
import json
import unittest
import uuid
from unittest.mock import patch
from psycopg.types.json import Jsonb
from tests.backend.test_mison_login import token
from lele_growth.plugins.credential_vault import CredentialVault
from lele_growth.plugins.private_bridge import PluginBridge
import base64, secrets, tempfile
from pathlib import Path
from tests.backend.test_mison_reads import FakeClient
from tests.backend.test_plugin_runtime import DatabaseFixture
from mison_booking import auth, read_api, read_store, handle_request, operations
from mison_booking.upstream import Client
from lele_growth.child_service import ApiError
from lele_plugin_sdk.bridge import BridgeError

class BookingApiTests(DatabaseFixture):
    def setUp(self):
        super().setUp()
        self.data['capabilities'] += ['plugin.private-state','plugin.credentials']
        self.data['platformApi']['minMinor'] = 1
        self.data['backend']['requestTimeoutSeconds'] = 45
        folder = tempfile.TemporaryDirectory(prefix='mison-booking-tests-')
        self.addCleanup(folder.cleanup)
        key = Path(folder.name)/'vault.key'
        key.write_text('test-v1:'+base64.urlsafe_b64encode(secrets.token_bytes(32)).decode());key.chmod(0o600)
        self.vault=CredentialVault(key);self.bridge=PluginBridge(self.service,self.vault)
        self.body={'operationId':str(uuid.uuid4()),'bindingRevision':0,'username':'fixture-user','password':'fixture-pass'}
        self.data['capabilities'] += ['plugin.external-operations']
        self.sql('UPDATE lele.plugin_releases SET manifest=%s WHERE release_id=%s',(Jsonb(self.data),self.release_id))
        self.ctx={**self.context(),'actorId':self.user_id}
        self.fake=FakeClient();self.fake.userid=42
        self.day=(read_api.now().date()+timedelta(days=3)).isoformat()
        self.live=[];self.cancelled=[];self.sent=[];self.remaining=5;self.drop=None;self.reject=False
        self.read_calls = []
        self.completed = []
        self.changed_courseware = {}
        self.changed_materials_visible = True
        self.courseware_rejection = None
        self.grouped_bookings = False
        self.course=lambda i:{'id':i,'title':f'合成课件{i}','category_id':5,'category_name':'测试分类','status':1,'student_file_url':f'https://file.mison.cn/course{i}.pdf'}
        for cache in (read_store.memo,read_store.cursors):cache.values.clear();cache.size=0
        read_store.teacher_cursors.clear()

    @contextmanager
    def connected(self):
        def invoke(context,action,payload):
            try:return self.bridge.handle(context,action,payload)['data']
            except ApiError as e:raise BridgeError(e.kind,e.error) from None
        def read(client,endpoint,body):
            self.read_calls.append((endpoint, deepcopy(body)))
            if endpoint=='onevoneGetTeacherInfo':
                occupied = {row['datestart'] for row in self.live}
                if self.grouped_bookings:
                    for row in self.live:
                        start = read_api.datetime.fromisoformat(row['datestart'])
                        occupied.update((start + timedelta(minutes=30*i)).strftime('%Y-%m-%d %H:%M')
                                        for i in range(len(str(row['courseware_id']).split(','))))
                return {'data':{**self.fake.teacher(101),'name':'Teacher 101','lessonTime':'25分钟/课时',
                    'all_date':[{'dtime':time,'is_dated':42 if body['ddate']+' '+time in occupied else 0} for time in ('19:00','19:30','20:00')]}}
            if endpoint=='onevoneGetDaysAvailable':return {'data':[1]*17}
            if endpoint=='getRecommendCourseware':return {'data':{'status':1,'list':[self.course(501+i) for i in range(body['count'])],'lastCourse':self.course(500)}}
            if endpoint=='getCoursewareCategoryTree':
                return {'data': {'tree': [{'id':6,'name':'其他级别','children':[]},
                                          {'id':7,'name':'剑桥英语','children':[
                                              {'id':5,'name':'Power up starter','children':[]},
                                          ]}]}}
            if endpoint=='getCoursewareList':return {'data':[self.course(501+i) for i in range(4)],'count':4}
            if endpoint=='onevoneGetChangeCoursewareTimes':return {'data':{'leftTimes':self.remaining,'allTimes':5}}
            if endpoint=='onevoneGetCancelCourseware':return {'data':deepcopy(self.cancelled),'count':len(self.cancelled)}
            if endpoint in ('getLiveList','getBackList'):
                records = self.live if endpoint == 'getLiveList' else self.completed
                return {'data': {'list':deepcopy(records),'allPage':1,'allRow':len(records),'lastPage':True}}
            if endpoint=='onevoneGetCancelLesson':return {'data':deepcopy(self.cancelled),'count':len(self.cancelled)}
            if endpoint=='courseClassResource':
                courseware_id = self.changed_courseware.get(str(body['cid']))
                if courseware_id and not self.changed_materials_visible:
                    courseware_id = next(row['courseware_id'] for row in self.live if str(row['cid']) == str(body['cid']))
                if courseware_id:
                    return {'data':[{'id':1, 'courseware_id':courseware_id, 'title':f'合成课件{courseware_id}',
                                     'category_id': 5, 'filepath':f'https://file.mison.cn/course{courseware_id}.pdf', 'use_type':1}]}
                row = next((record for record in self.live if str(record['cid']) == str(body['cid'])), {})
                return {'data':[{'id':1,'filename':'学生资料','filepath':'https://file.mison.cn/student.pdf',
                                 'courseware_id':row.get('courseware_id'), 'category_id':5, 'use_type':1}]}
            return self.fake.call(endpoint,body)
        def mutate(client,endpoint,body):
            self.sent.append((endpoint,deepcopy(body)))
            if self.reject:raise auth.AuthError('UPSTREAM_REJECTED','时段不可约')
            if endpoint=='onevoneAppointment':
                ids=body['courseware_id'].split(',')
                starts_at = read_api.datetime.fromisoformat(body['ddate']+'T'+body['dtime'])
                if self.grouped_bookings:
                    cid = 9000 + len(self.sent)
                    end = starts_at + timedelta(minutes=30*(len(ids)-1)+25)
                    self.live.append({**self.fake.record(cid, starts_at.strftime('%Y-%m-%d %H:%M')),
                                      'dateend': end.strftime('%H:%M'), 'teachername': 'Teacher 101',
                                      'courseware_id': body['courseware_id'], 'courseid': str(12345+cid), 'bid': '7654'})
                else:
                    for i,course in enumerate(ids):
                        start=(starts_at+timedelta(minutes=30*i)).strftime('%Y-%m-%d %H:%M')
                        self.live.append({**self.fake.record(9000+len(self.live),start),'teachername':'Teacher 101','courseware_id':course,'courseid':'12345'})
                data=[]
            elif endpoint=='teacherCollect':
                self.fake.favorite_rows=[r for r in self.fake.favorite_rows if int(r['tid'])!=body['tid']]
                if body['status']==1:self.fake.favorite_rows.append(self.fake.teacher(body['tid']))
                data=[]
            elif endpoint=='onevonePreviewCourseware':self.remaining-=1;data='https://file.mison.cn/preview.pdf'
            elif endpoint == 'onevoneChangeCourseware':
                if self.courseware_rejection:
                    raise auth.AuthError('UPSTREAM_REJECTED', self.courseware_rejection)
                self.changed_courseware[body['cid']] = str(body['new_courseware_id'])
                data = None
            elif endpoint == 'courseSort':
                by_cid = {str(row['cid']): row for row in self.live}
                chosen = [by_cid[cid] for cid in body['cid'].split(',')]
                assignments = sorted((row['courseware_id'], row['course_name']) for row in chosen)
                for row, (course_id, title) in zip(chosen, assignments):
                    row['courseware_id'], row['course_name'] = course_id, title
                data = None
            elif endpoint=='cancelLesson':
                row=next(r for r in self.live if r['cid']==body['cid']);self.cancel_target=deepcopy(row);self.live.remove(row);data={'status':1}
            elif endpoint=='onevoneSaveCancelLesson':
                row=self.cancel_target
                record = {'dateTime':row['datestart'],'teachername':row['teachername'],'course_name':row['course_name'],'courseware_id':row['courseware_id']}
                if self.grouped_bookings:
                    record.update(dateTime=f"{row['datestart']}-{row['dateend']}", courseid=row['courseid'], bid=row['bid'])
                else:
                    record['cid'] = row['cid']
                self.cancelled.append(record);data=[]
            else:raise AssertionError(endpoint)
            if endpoint==self.drop:raise auth.AuthError('RESULT_UNCERTAIN','模拟上游已写入但响应丢失')
            if endpoint == 'onevoneChangeCourseware':
                return {'code': 200, 'msg': '更换成功'}
            if endpoint == 'courseSort':
                return {'code': 501, 'msg': '您的排序操作已成功'}
            return {'code':200,'data':data}
        with patch.object(auth.BridgeClient,'call',side_effect=invoke),patch.object(Client,'call',read),patch.object(Client,'mutate',mutate),patch.object(auth,'upstream_login',return_value={'token':token(),'userid':'42','expiresAt':(read_api.now()+timedelta(days=29)).isoformat(),'maskedAccount':'fixture'}):
            if not self.bridge.handle(self.ctx,'session.get',{})['data']['status']=='connected':
                result=handle_request(self.ctx,'connection/login','POST',self.body)
                assert result['ok'],result
            yield

    def run_api(self,path,method='GET',body=None):
        value=handle_request(self.ctx,path,method,body or {})
        self.assertTrue(value['ok'],value)
        return value['data']

    def create_draft(self,starts=None):
        return self.run_api('drafts','POST',{'operationId':str(uuid.uuid4()),'bindingRevision':1,'teacherId':'101','date':self.day,'slotStarts':starts or ['19:00','19:30']})

    def submit_body(self,draft):return {'operationId':str(uuid.uuid4()),'bindingRevision':1,'draftId':draft['id'],'expectedRevision':draft['revision']}

    def booked_courseware_request(self, courseware_id='501', day=None):
        self.live.append({**self.fake.record(9000, (day or self.day) + ' 19:00'),
                          'courseware_id': courseware_id, 'course_name': '合成课件501', 'courseid': '12345'})
        booking = self.run_api('bookings/pages?status=upcoming')['items'][0]
        path = f"bookings/{booking['key']}/courseware"
        body = {'operationId': str(uuid.uuid4()), 'bindingRevision': 1,
                'snapshotVersion': booking['snapshotVersion'], 'coursewareId': '502'}
        return booking, path, body

    def order_request(self):
        for cid, time, course_id in ((9010, '19:00', '503'), (9001, '19:30', '501'), (9002, '20:00', '502')):
            self.live.append({**self.fake.record(cid, f'{self.day} {time}'), 'courseware_id': course_id,
                              'course_name': f'合成课件{course_id}'})
        bookings = self.run_api('bookings/pages?status=upcoming')['items']
        return {'operationId': str(uuid.uuid4()), 'bindingRevision': 1, 'items': [
            {'bookingKey': booking['key'], 'snapshotVersion': booking['snapshotVersion']}
            for booking in (bookings[2], bookings[0])
        ]}

    def test_adjust_order_dispatches_only_selected_cids_in_time_order(self):
        with self.connected():
            body = self.order_request()
            self.assertEqual(self.run_api('bootstrap')['features']['adjustOrder']['mode'], 'native')
            result = self.run_api('bookings/adjust-order', 'POST', body)
            self.assertEqual(result['state'], 'succeeded')
            self.assertEqual(result['kind'], 'adjust-order')
            self.assertCountEqual(result['result']['bookingKeys'], [item['bookingKey'] for item in body['items']])
            updated = self.run_api('bookings/pages?status=upcoming')['items']
            self.assertEqual([booking['courseware']['id'] for booking in updated], ['502', '501', '503'])
            replay = {**body, 'items': list(reversed(body['items']))}
            self.assertEqual(self.run_api('bookings/adjust-order', 'POST', replay), result)
            self.assertEqual(self.sent, [('courseSort', {'cid': '9010,9002'})])

    def test_adjust_order_checks_revisions_after_acquiring_the_account_lease(self):
        with self.connected():
            body = self.order_request()
            duplicate = {**body, 'items': [body['items'][0]] * 2}
            rejected = handle_request(self.ctx, 'bookings/adjust-order', 'POST', duplicate)
            self.assertEqual(rejected['error']['code'], 'VALIDATION_ERROR')
            begin = operations.begin

            def begin_with_changed_courseware(*args, **kwargs):
                operation = begin(*args, **kwargs)
                self.live[0]['courseware_id'] = '505'
                return operation

            with patch.object(operations, 'begin', side_effect=begin_with_changed_courseware):
                rejected = self.run_api('bookings/adjust-order', 'POST', body)
            self.assertEqual(rejected['state'], 'failed')
            self.assertEqual(rejected['result']['errorCode'], 'REVISION_CONFLICT')
            self.assertEqual(self.sent, [])

    def test_adjust_order_lost_response_can_be_read_but_is_not_replayed(self):
        with self.connected():
            body = self.order_request()
            self.drop = 'courseSort'
            pending = self.run_api('bookings/adjust-order', 'POST', body)
            self.assertEqual(pending['state'], 'uncertain')
            self.assertEqual(self.run_api(f"operations/{pending['operationId']}"), pending)
            self.assertEqual(self.run_api('bookings/adjust-order', 'POST', body), pending)
            self.assertEqual(self.sent, [('courseSort', {'cid': '9010,9002'})])

    def test_booked_courseware_change_at_zero_quota_confirms_materials_before_list_sync(self):
        with self.connected():
            self.remaining = 0
            booking, path, body = self.booked_courseware_request()
            self.completed.append({**self.fake.record(8000), 'courseware_id': '502,504'})
            self.live.append({**self.fake.record(9001, self.day + ' 19:30'), 'courseware_id': '503'})
            catalog = self.course
            self.course = lambda i: {**catalog(i), 'choosed': int(i in (501, 502, 503, 504))}
            self.assertTrue(booking['actions']['changeCourseware']['allowed'])
            categories = self.run_api(f"{path}?snapshotVersion={body['snapshotVersion']}")
            self.assertEqual(categories['nodes'][0]['id'], '6')
            self.assertEqual(categories['currentCategoryId'], '5')
            choices = self.run_api(f"{path}?categoryId=5&snapshotVersion={body['snapshotVersion']}")
            self.assertTrue(choices['items'][0]['selectedElsewhere'])
            self.assertIs(choices['items'][1]['learned'], True)
            self.assertFalse(choices['items'][1]['selectedElsewhere'])
            self.assertIsNone(choices['items'][2]['learned'])
            self.assertTrue(choices['items'][2]['selectedElsewhere'])
            self.assertIs(choices['items'][3]['learned'], True)
            self.assertFalse(choices['items'][3]['selectedElsewhere'])
            result = self.run_api(path, 'PUT', body)
            self.assertEqual(result['state'], 'succeeded')
            self.assertEqual(result['kind'], 'change-courseware')
            self.assertEqual(result['result']['previousCoursewareId'], '501')
            updated = result['result']['booking']
            self.assertEqual(updated['key'], booking['key'])
            self.assertEqual(updated['startsAt'], booking['startsAt'])
            self.assertEqual(updated['courseware']['title'], '合成课件502')
            self.assertEqual(self.live[0]['courseware_id'], '501')
            self.assertEqual(self.run_api(path, 'PUT', body), result)
            self.assertEqual(self.sent, [('onevoneChangeCourseware', {'cid': '9000', 'old_courseware_id': '501',
                              'new_courseware_id': 502, 'user1v1_id': '70001', 'userid': 42})])
            self.assertIn(('courseClassResource', {'cid': '9000', 'type': 'live', 'lessonid': '12345'}), self.read_calls)
            self.assertNotIn('onevoneGetChangeCoursewareTimes', [endpoint for endpoint, _ in self.read_calls])
            files = self.run_api(f"bookings/{booking['key']}/resources")['items']
            self.assertEqual(files[0]['url'], 'https://file.mison.cn/course502.pdf')

    def test_booked_courseware_timeout_reconciles_without_resending(self):
        with self.connected():
            _, path, body = self.booked_courseware_request()
            self.run_api(f"{path}?categoryId=5&snapshotVersion={body['snapshotVersion']}")
            self.changed_materials_visible = False
            self.drop = 'onevoneChangeCourseware'
            self.assertEqual(self.run_api(path, 'PUT', body)['state'], 'uncertain')
            operation = f"operations/{body['operationId']}"
            self.assertEqual(self.run_api(operation)['state'], 'uncertain')
            self.assertEqual(self.run_api(path, 'PUT', body)['state'], 'uncertain')
            self.changed_materials_visible = True
            result = self.run_api(operation)
            self.assertEqual(result['state'], 'succeeded')
            self.assertEqual(result['result']['booking']['courseware']['id'], '502')
            self.assertEqual(len(self.sent), 1)

    def test_booked_courseware_surfaces_upstream_rejection(self):
        with self.connected():
            _, path, body = self.booked_courseware_request()
            self.run_api(f"{path}?categoryId=5&snapshotVersion={body['snapshotVersion']}")
            self.courseware_rejection = '今日更换次数已用完'
            result = self.run_api(path, 'PUT', body)
            self.assertEqual((result['state'], result['message']), ('failed', self.courseware_rejection))
            self.assertEqual(self.run_api(path, 'PUT', body), result)
            self.assertEqual(self.changed_courseware, {})
            self.assertEqual(len(self.sent), 1)

    def test_booked_courseware_checks_booking_revision_and_fresh_candidate(self):
        with self.connected():
            _, path, body = self.booked_courseware_request()
            self.run_api(f"{path}?categoryId=5&snapshotVersion={body['snapshotVersion']}")
            stale = handle_request(self.ctx, path, 'PUT', {**body, 'snapshotVersion': 'stale'})
            self.assertEqual(stale['error']['code'], 'REVISION_CONFLICT')
            catalog = self.course
            self.course = lambda i: {**catalog(i), 'status': 0 if i == 502 else 1}
            result = self.run_api(path, 'PUT', body)
            self.assertEqual(result['state'], 'failed')
            self.assertEqual(result['result']['errorCode'], 'COURSEWARE_UNAVAILABLE')
            self.assertEqual(self.sent, [])

    def test_booked_courseware_checks_current_reservations_again_before_writing(self):
        with self.connected():
            _, path, body = self.booked_courseware_request()
            self.completed.append({**self.fake.record(8000), 'courseware_id': '502'})
            choices = self.run_api(f"{path}?categoryId=5&snapshotVersion={body['snapshotVersion']}")
            self.assertFalse(choices['items'][1]['selectedElsewhere'])
            self.live.append({**self.fake.record(9001, self.day + ' 19:30'), 'courseware_id': '502'})
            result = self.run_api(path, 'PUT', body)
            self.assertEqual(result['state'], 'failed')
            self.assertIn('已用于待上课的预约', result['message'])
            self.assertEqual(self.sent, [])

    def test_booked_courseware_rejects_grouped_or_already_started_lessons(self):
        with self.connected():
            yesterday = (read_api.now().date() - timedelta(days=1)).isoformat()
            for courseware_id, day in (('501,502', self.day), ('501', yesterday)):
                with self.subTest(courseware_id=courseware_id, day=day):
                    self.live.clear()
                    booking, path, body = self.booked_courseware_request(courseware_id, day)
                    self.assertFalse(booking['actions']['changeCourseware']['allowed'])
                    result = handle_request(self.ctx, path, 'PUT', body)
                    self.assertEqual(result['error']['code'], 'ACTION_UNAVAILABLE')
            self.assertEqual(self.sent, [])

    def test_favorite_set_unset_and_operation_replay_no_duplicate_dispatch(self):
        with self.connected():
            body={'operationId':str(uuid.uuid4()),'bindingRevision':1,'favorite':True}
            result=self.run_api('teachers/101/favorite','PUT',body)
            self.assertEqual(result,{'teacherId':'101','favorite':True})
            self.assertEqual(self.run_api('teachers/101/favorite','PUT',body),result)
            self.assertEqual(len(self.sent),1)
            self.assertEqual(self.sent[0],('teacherCollect',{'userid':42,'tid':101,'status':1}))
            body={**body,'operationId':str(uuid.uuid4()),'favorite':False}
            self.assertFalse(self.run_api('teachers/101/favorite','PUT',body)['favorite'])
            self.assertEqual(self.sent[-1][1]['status'],0)
            self.assertEqual(self.fake.favorite_rows,[])

    def test_favorite_uncertain_response_reconciles_with_reads_only(self):
        with self.connected():
            self.drop='teacherCollect'
            body={'operationId':str(uuid.uuid4()),'bindingRevision':1,'favorite':True}
            self.assertTrue(self.run_api('teachers/101/favorite','PUT',body)['favorite'])
            self.assertEqual(len(self.sent),1)
            op=self.run_api('operations/'+body['operationId'])
            self.assertEqual(op['state'],'succeeded')
            self.assertEqual(len(self.sent),1)

    def test_unfavorite_temporarily_unbookable_teacher(self):
        with self.connected():
            self.fake.favorite_rows = [{'tid': 101}, self.fake.teacher(102)]
            read = Client.call

            def call(client, endpoint, body):
                if endpoint == 'onevoneGetTeacherInfo':
                    raise auth.AuthError('UPSTREAM_REJECTED', '该老师由于个人原因暂时无法预约')
                return read(client, endpoint, body)

            body = {'operationId': str(uuid.uuid4()), 'bindingRevision': 1, 'favorite': False}
            expected = {'teacherId': '101', 'favorite': False}
            with patch.object(Client, 'call', call):
                self.assertEqual(self.run_api('teachers/101/favorite', 'PUT', body), expected)
                self.assertEqual(self.run_api('teachers/101/favorite', 'PUT', body), expected)
                already_removed = {**body, 'operationId': str(uuid.uuid4())}
                self.assertEqual(self.run_api('teachers/101/favorite', 'PUT', already_removed), expected)
            self.assertEqual(self.sent, [('teacherCollect', {'userid': 42, 'tid': 101, 'status': 0})])
            self.assertEqual([item['tid'] for item in self.fake.favorite_rows], [102])

    def test_smart_teacher_favorite_passes_contract_and_rejects_invalid_binding(self):
        with self.connected():
            original=self.fake.teacher
            with patch.object(self.fake,'teacher',side_effect=lambda tid:original(tid,smart=1)):
                body={'operationId':str(uuid.uuid4()),'bindingRevision':1,'favorite':True}
                self.run_api('teachers/101/favorite','PUT',body)
                self.assertEqual(self.sent[-1][1]['user1v1_id'],'70001')
                bad=handle_request(self.ctx,'teachers/101/favorite','PUT',{**body,'operationId':str(uuid.uuid4()),'bindingRevision':0})
                self.assertFalse(bad['ok'])
                self.assertEqual(len(self.sent),1)
                self.run_api('teachers/101/favorite', 'PUT', {**body, 'operationId': str(uuid.uuid4()), 'favorite': False})
                self.assertEqual(self.sent[-1], ('teacherCollect', {'userid': 42, 'tid': 101, 'status': 0, 'user1v1_id': '70001'}))

    def test_two_lesson_csv_single_dispatch_persistent_receipt_and_cid_match(self):
        with self.connected():
            d=self.create_draft();self.assertTrue(d['valid']);body=self.submit_body(d)
            result=self.run_api('bookings','POST',body)
            self.assertEqual(result['state'],'succeeded');self.assertEqual(len(result['result']['bookingKeys']),2)
            self.run_api('bookings','POST',body)
            self.run_api('operations/'+body['operationId'])
            self.assertEqual(len(self.sent),1)
            self.assertEqual(self.sent[0],('onevoneAppointment',{'tid':101,'userid':42,'ddate':self.day,'dtime':'19:00','user1v1_id':'70001','lesson_period':2,'courseware_id':'501,502'}))
            self.assertEqual(self.sql('SELECT state FROM lele.plugin_external_operations WHERE operation_id=%s',(body['operationId'],)),[('succeeded',)])
            self.assertNotIn('token',json.dumps(result))

    def test_response_lost_reconciliation_never_resends(self):
        with self.connected():
            d=self.create_draft();body=self.submit_body(d);self.drop='onevoneAppointment'
            result=self.run_api('bookings','POST',body)
            self.assertEqual(result['state'],'succeeded') # Only read matching confirms.
            self.run_api('bookings','POST',body);self.assertEqual(len(self.sent),1)

    def test_grouped_booking_and_cancel_recover_after_lost_responses(self):
        self.grouped_bookings = True
        with self.connected(), patch.object(operations, 'reconcile_book', side_effect=auth.AuthError('UPSTREAM_UNAVAILABLE', '等待列表')):
            body = self.submit_body(self.create_draft())
            self.drop = 'onevoneAppointment'
            self.assertEqual(self.run_api('bookings', 'POST', body)['state'], 'uncertain')
        with self.connected():
            booked = self.run_api('operations/'+body['operationId'])
            self.assertEqual(booked['state'], 'succeeded')
            self.assertEqual([lesson['state'] for lesson in booked['result']['lessons']], ['succeeded', 'succeeded'])
            self.assertEqual(len(booked['result']['bookingKeys']), 1)
            row = self.live[0]
            self.cancelled.append({'bid': row['bid'], 'courseid': '99999', 'dateTime': f"{row['datestart']}-{row['dateend']}",
                                   'teachername': row['teachername'], 'course_name': row['course_name'], 'courseware_id': row['courseware_id']})
            booking = self.run_api('bookings')['items'][0]
            self.assertEqual(booking['lessonCount'], 2)
            self.assertEqual(booking['lessonTimes'], ['19:00–19:25', '19:30–19:55'])
            path = 'bookings/'+booking['key']+'/cancel'
            body = {'operationId':str(uuid.uuid4()), 'bindingRevision':1, 'snapshotVersion':booking['snapshotVersion'], 'adjustLessons':False}
            self.drop = 'onevoneSaveCancelLesson'
            self.assertEqual(self.run_api(path, 'POST', body)['state'], 'needs_repair')
            self.assertEqual(self.live, [])
            actual = self.cancelled.pop()
            self.assertEqual(self.run_api('operations/'+body['operationId'])['state'], 'needs_repair')
            self.cancelled.append(actual)
            self.assertEqual(self.run_api('operations/'+body['operationId'])['state'], 'succeeded')
            self.assertEqual([endpoint for endpoint, _ in self.sent],
                             ['onevoneAppointment', 'cancelLesson', 'onevoneSaveCancelLesson'])
            self.assertEqual(self.sent[1][1]['cid'], self.sent[2][1]['cid'])

    def test_ambiguous_match_cannot_claim_success_or_resend(self):
        with self.connected(),patch.object(operations,'reconcile_book',side_effect=auth.AuthError('UPSTREAM_UNAVAILABLE','读取失败')):
            d=self.create_draft();body=self.submit_body(d);self.drop='onevoneAppointment'
            result=self.run_api('bookings','POST',body);self.assertEqual(result['state'],'uncertain')
        with self.connected():
            result=self.run_api('operations/'+body['operationId']);self.assertEqual(result['state'],'succeeded')
            self.assertEqual(len(self.sent),1)

    def test_gaps_stale_binding_and_duplicate_courseware_fail_before_write(self):
        with self.connected():
            for changes in ({'bindingRevision':0},{'slotStarts':['19:00','20:00']}):
                body={'operationId':str(uuid.uuid4()),'bindingRevision':1,'teacherId':'101','date':self.day,'slotStarts':['19:00'],**changes}
                self.assertFalse(handle_request(self.ctx,'drafts','POST',body)['ok'])
            d=self.create_draft();self.run_api(f"courseware?categoryId=5&draftId={d['id']}&slotStart=19:00")
            result=handle_request(self.ctx,f"drafts/{d['id']}/lessons/19%3A00/courseware",'PUT',{'operationId':str(uuid.uuid4()),'bindingRevision':1,'expectedRevision':1,'coursewareId':'502','source':'category'})
            self.assertEqual(result['error']['code'],'COURSEWARE_DUPLICATE');self.assertEqual(self.sent,[])

    def test_manual_choice_is_local_and_zero_quota_does_not_block_booking(self):
        with self.connected():
            d=self.create_draft(['19:00']);self.remaining=0
            self.run_api(f"courseware?categoryId=5&draftId={d['id']}&slotStart=19:00")
            changed=self.run_api(f"drafts/{d['id']}/lessons/19%3A00/courseware",'PUT',{'operationId':str(uuid.uuid4()),'bindingRevision':1,'expectedRevision':1,'coursewareId':'503','source':'category'})
            self.assertEqual(changed['state'],'succeeded');self.assertEqual(self.sent,[])
            d=changed['result']['draft'];result=self.run_api('bookings','POST',self.submit_body(d));self.assertEqual(result['state'],'succeeded')
            self.assertEqual(self.sent[0][1]['courseware_id'],'503')

    def test_preview_opens_student_file_without_debit(self):
        with self.connected():
            self.remaining=0
            self.course=lambda i:{'id':i,'title':f'合成课件{i}','category_id':5,'category_name':'测试分类','status':1,
                'student_file_url':'https://file.mison.cn/courseware/91/PU0 U4 At home L2 语音练习1.pdf' if i==501 else f'https://file.mison.cn/course{i}.pdf'}
            d=self.create_draft(['19:00']);body={'operationId':str(uuid.uuid4()),'bindingRevision':1,'draftId':d['id'],'expectedRevision':1,'slotStart':'19:00'}
            r=self.run_api('courseware/501/preview','POST',body)
            self.assertEqual(r['state'],'succeeded');self.assertNotIn('quota',r['result'])
            self.assertEqual(r['result']['resource']['mimeType'],'application/pdf')
            self.assertEqual(r['result']['resource']['url'],'https://file.mison.cn/courseware/91/PU0%20U4%20At%20home%20L2%20%E8%AF%AD%E9%9F%B3%E7%BB%83%E4%B9%A01.pdf')
            self.assertEqual(self.sql('SELECT count(*) FROM lele.plugin_resource_tickets WHERE child_id=%s',(self.ctx['childId'],)),[(0,)])
            self.run_api('courseware/501/preview','POST',body)
            self.run_api('operations/'+body['operationId'])
            self.run_api('courseware/501/preview','POST',{**body,'operationId':str(uuid.uuid4())})
            self.assertEqual(self.sent,[]);self.assertEqual(self.remaining,0)

    def test_direct_preview_rejects_missing_or_untrusted_student_files(self):
        with self.connected():
            draft=self.create_draft(['19:00'])
            body={'bindingRevision':1,'draftId':draft['id'],'expectedRevision':1,'slotStart':'19:00'}
            bad=handle_request(self.ctx,'courseware/501/preview','POST',{**body,'operationId':str(uuid.uuid4()),'bindingRevision':0})
            self.assertEqual(bad['error']['code'],'BINDING_CHANGED')
            for url in (None,'https://example.com/student.pdf','https://file.mison.cn/teacher.pptx'):
                self.sql("UPDATE lele.plugin_private_records SET payload=jsonb_set(payload,'{_assets,501,student_file_url}',%s) WHERE child_id=%s AND record_id=%s",(Jsonb(url),self.ctx['childId'],draft['id']))
                result=handle_request(self.ctx,'courseware/501/preview','POST',{**body,'operationId':str(uuid.uuid4())})
                self.assertFalse(result['ok'])
            self.assertEqual(self.sent,[])
            self.assertEqual(self.sql('SELECT operation_id FROM lele.plugin_external_operations WHERE child_id=%s',(self.ctx['childId'],)),[])

    def test_cancel_two_steps_and_unknown_marker_read_only_recovery(self):
        with self.connected():
            d=self.create_draft(['19:00']);self.run_api('bookings','POST',self.submit_body(d))
            b=self.run_api('bookings')['items'][0];self.drop='onevoneSaveCancelLesson'
            body={'operationId':str(uuid.uuid4()),'bindingRevision':1,'snapshotVersion':b['snapshotVersion'],'adjustLessons':False}
            r=self.run_api('bookings/'+b['key']+'/cancel','POST',body);self.assertEqual(r['state'],'needs_repair')
            self.assertEqual(self.sent[-2:],[('cancelLesson',{'userid':42,'cid':9000}),('onevoneSaveCancelLesson',{'userid':42,'cid':9000,'status':1,'adjust_lessons':0})])
            r=self.run_api('operations/'+body['operationId']);self.assertEqual(r['state'],'succeeded')
            self.run_api('bookings/'+b['key']+'/cancel','POST',body);self.assertEqual(len(self.sent),3)

    def test_draft_revision_and_operation_conflict(self):
        with self.connected():
            d=self.create_draft();body=self.submit_body(d);self.reject=True
            r=self.run_api('bookings','POST',body);self.assertEqual(r['state'],'failed')
            self.run_api('bookings','POST',body);self.assertEqual(len(self.sent),1)
            bad=handle_request(self.ctx,'bookings','POST',{**body,'expectedRevision':2});self.assertEqual(bad['error']['code'],'OPERATION_CONFLICT')

    def test_draft_has_no_fixed_expiry(self):
        with self.connected():
            draft=self.create_draft()
            self.assertIsNone(draft['expiresAt'])
            self.assertEqual(self.sql('SELECT expires_at FROM lele.plugin_private_records WHERE record_id=%s',(draft['id'],)),[(None,)])
            self.assertEqual(self.sent,[])

    def legacy_draft(self):
        draft=self.create_draft(['19:00'])
        self.sql("""UPDATE lele.plugin_private_records
            SET expires_at=now()-interval '1 hour',
                payload=jsonb_set(payload,'{expiresAt}',to_jsonb('2000-01-01T00:00:00+08:00'::text))
            WHERE record_id=%s""",(draft['id'],))
        return draft

    def test_legacy_expired_draft_can_read_change_preview_and_submit(self):
        with self.connected():
            draft=self.legacy_draft()
            restored=self.run_api('drafts/'+draft['id'])
            self.assertIsNone(restored['expiresAt'])
            self.assertEqual(restored['revision'],draft['revision'])
            self.assertTrue(self.run_api(f"courseware?categoryId=5&draftId={draft['id']}&slotStart=19:00")['items'])
            preview=self.run_api('courseware/501/preview','POST',{
                'operationId':str(uuid.uuid4()),'bindingRevision':1,
                'draftId':draft['id'],'expectedRevision':draft['revision'],'slotStart':'19:00'})
            self.assertEqual(preview['state'],'succeeded')
            changed=self.run_api(f"drafts/{draft['id']}/lessons/19%3A00/courseware",'PUT',{
                'operationId':str(uuid.uuid4()),'bindingRevision':1,'expectedRevision':draft['revision'],
                'coursewareId':'503','source':'category'})
            restored=changed['result']['draft']
            self.assertIsNone(restored['expiresAt'])
            self.assertEqual(self.sql('SELECT expires_at FROM lele.plugin_private_records WHERE record_id=%s',(draft['id'],)),[(None,)])
            self.assertEqual(self.sent,[])
            self.assertEqual(self.run_api('bookings','POST',self.submit_body(restored))['state'],'succeeded')
            self.assertEqual(len(self.sent),1)
            self.assertEqual(self.sent[0][1]['courseware_id'],'503')

    def test_legacy_expired_draft_still_checks_binding_and_real_slots(self):
        with self.connected():
            draft=self.legacy_draft()
            self.sql("""UPDATE lele.plugin_private_records
                SET payload=jsonb_set(payload,'{_scope,1}','99'::jsonb) WHERE record_id=%s""",(draft['id'],))
            rejected=handle_request(self.ctx,'drafts/'+draft['id'],'GET',{})
            self.assertFalse(rejected['ok'])
            self.sql("""UPDATE lele.plugin_private_records
                SET payload=jsonb_set(payload,'{_scope,1}','1'::jsonb) WHERE record_id=%s""",(draft['id'],))
            # Simulate someone else taking the slot after this draft was created.
            self.live.append({**self.fake.record(9000,self.day+' 19:00'),'courseware_id':'501','courseid':'12345'})
            rejected=handle_request(self.ctx,'bookings','POST',self.submit_body(draft))
            self.assertEqual(rejected['error']['code'],'SLOT_UNAVAILABLE')
            self.assertEqual(self.sent,[])

    def test_legacy_expired_draft_creation_replay_and_direct_submit(self):
        with self.connected():
            draft=self.legacy_draft()
            replayed=self.run_api('drafts','POST',{
                'operationId':draft['id'],'bindingRevision':1,'teacherId':'101',
                'date':self.day,'slotStarts':['19:00']})
            self.assertEqual(replayed['id'],draft['id'])
            self.assertEqual(replayed['revision'],draft['revision'])
            bad=handle_request(self.ctx,'drafts','POST',{
                'operationId':draft['id'],'bindingRevision':1,'teacherId':'101',
                'date':self.day,'slotStarts':['19:00','19:30']})
            self.assertEqual(bad['error']['code'],'OPERATION_CONFLICT')
            self.assertEqual(self.sent,[])
            body=self.submit_body(draft)
            self.assertEqual(self.run_api('bookings','POST',body)['state'],'succeeded')
            self.run_api('bookings','POST',body)
            self.assertEqual(len(self.sent),1)
            self.assertEqual(self.sql('SELECT expires_at FROM lele.plugin_private_records WHERE record_id=%s',(draft['id'],)),[(None,)])

    def test_private_expiry_default_and_explicit_opt_in_remain_scoped(self):
        with self.connected():
            draft=self.legacy_draft()
            payload={'collection':'booking-draft','recordId':draft['id']}
            self.assertIsNone(self.bridge.handle(self.ctx,'private.get',payload)['data']['record'])
            record=self.bridge.handle(self.ctx,'private.get',{**payload,'includeExpired':True})['data']['record']
            self.assertEqual(record['payload']['id'],draft['id'])
            with self.assertRaises(ApiError):
                self.bridge.handle(self.ctx,'private.get',{**payload,'includeExpired':'true'})
            with self.assertRaises(ApiError):
                self.bridge.handle({**self.ctx,'childId':str(uuid.uuid4())},'private.get',{**payload,'includeExpired':True})

    def test_concurrent_operation_claim_only_one_wins(self):
        with self.connected():
            context=self.ctx
            def claim(i):
                try:
                    return self.bridge.handle(context,'operation.begin',{'operationId':str(uuid.uuid4()),'bindingRevision':1,'kind':'book','canonicalRequest':{'i':i}})['data']['mayExecute']
                except ApiError:return False
            with ThreadPoolExecutor(max_workers=4) as pool:outcomes=list(pool.map(claim,range(4)))
            self.assertEqual(sum(outcomes),1)

    def test_student_materials_and_app_only_learning_entry(self):
        with self.connected():
            d=self.create_draft(['19:00']);self.run_api('bookings','POST',self.submit_body(d));b=self.run_api('bookings')['items'][0]
            resource=self.run_api('bookings/'+b['key']+'/resources')['items'][0]
            self.assertEqual(resource['url'],'https://file.mison.cn/student.pdf')
            self.assertEqual(resource['mimeType'],'application/pdf')
            r=self.run_api('bookings/'+b['key']+'/actions/classroom','POST',{'operationId':str(uuid.uuid4())})
            self.assertEqual(r['result']['resource']['action'],'instructions');self.assertEqual(len(self.sent),1)

    def test_host_no_longer_issues_media_tickets(self):
        with self.connected(), self.assertRaises(ApiError) as failure:
            self.bridge.handle(self.ctx,'resource.issue',{'purpose':'courseware-pdf','url':'https://file.mison.cn/student.pdf'})
        self.assertEqual(failure.exception.kind,'plugin_bridge_action_unavailable')

    def test_partial_booking_and_worker_restart_reconciliation(self):
        with self.connected(),patch.object(operations,'reconcile_book',side_effect=auth.AuthError('UPSTREAM_UNAVAILABLE','读取失败')):
            draft=self.create_draft();body=self.submit_body(draft);self.drop='onevoneAppointment'
            self.run_api('bookings','POST',body)
            saved=self.live.pop()
        for cache in (read_store.memo,read_store.cursors):cache.values.clear();cache.size=0
        read_store.teacher_cursors.clear()
        with self.connected():
            result=self.run_api('operations/'+body['operationId'])
            self.assertEqual(result['state'],'partially_succeeded')
            self.assertEqual([r['state'] for r in result['result']['lessons']],['succeeded','uncertain'])
            self.live.append(saved)
            self.assertEqual(self.run_api('operations/'+body['operationId'])['state'],'succeeded')
            self.assertEqual(len(self.sent),1)

    def test_staggered_partial_booking_reads_keep_confirmed_lessons_and_receipt_time(self):
        with self.connected():
            draft = self.create_draft(['19:00', '19:30', '20:00'])
            body = self.submit_body(draft)
            self.drop = 'onevoneAppointment'
            missing = auth.AuthError('UPSTREAM_UNAVAILABLE', '回执尚未同步。')
            with patch.object(operations, 'reconcile_book', side_effect=missing):
                self.run_api('bookings', 'POST', body)
            third = self.live.pop()
            path = 'operations/' + body['operationId']
            partial = self.run_api(path)
            self.assertEqual(partial['state'], 'partially_succeeded')
            self.assertEqual([item['startTime'] for item in partial['result']['bookingEvidence']], ['19:00', '19:30'])
            self.live.pop()
            self.assertEqual(self.run_api(path), partial)
            self.live[:] = [third]
            reconciled = self.run_api(path)
            self.assertEqual(reconciled['state'], 'succeeded')
            self.assertEqual([item['startTime'] for item in reconciled['result']['bookingEvidence']],
                             ['19:00', '19:30', '20:00'])
            self.assertEqual(len(self.sent), 1)

    def test_manual_acknowledgement_only_after_lease_and_without_resend(self):
        with self.connected():
            draft=self.create_draft(['19:00']);body=self.submit_body(draft)
            self.drop='onevoneAppointment'
            with patch.object(operations,'reconcile_book',side_effect=auth.AuthError('UPSTREAM_UNAVAILABLE','读取失败')):
                self.run_api('bookings','POST',body)
            ack={'bindingRevision':1,'confirmedInApp':True}
            rejected=handle_request(self.ctx,'operations/'+body['operationId']+'/acknowledge','POST',ack)
            self.assertEqual(rejected['error']['code'],'OPERATION_IN_PROGRESS')
            self.sql("UPDATE lele.plugin_external_operations SET updated_at=now()-interval '61 seconds' WHERE operation_id=%s",(body['operationId'],))
            result=self.run_api('operations/'+body['operationId']+'/acknowledge','POST',ack)
            self.assertEqual(result['state'],'cancelled');self.assertEqual(len(self.sent),1)

    def test_terminal_request_cannot_be_dispatched_again(self):
        with self.connected():
            draft=self.create_draft(['19:00']);body=self.submit_body(draft)
            self.run_api('bookings','POST',body)
            value=self.bridge.handle(self.ctx,'operation.get',{'operationId':body['operationId']})['data']
            with self.assertRaises(ApiError):
                self.bridge.handle(self.ctx,'operation.mark-dispatch',{'operationId':body['operationId'],'canonicalRequest':value['canonicalRequest'],'expectedStageVersion':value['stageVersion']})
            self.assertEqual(len(self.sent),1)

    def test_same_upstream_account_across_children_shares_write_fence(self):
        with self.connected():
            peer=str(uuid.uuid4())
            def peer_fixture(cur):
                cur.execute("INSERT INTO lele.children(id,name,owner_id) VALUES(%s,'peer',%s)",(peer,self.user_id))
                cur.execute('INSERT INTO lele.memberships(child_id,user_id,membership_version) VALUES(%s,%s,%s)',(peer,self.user_id,str(uuid.uuid4())))
                cur.execute('INSERT INTO lele.child_plugins(child_id,plugin_id,installed,enabled) VALUES(%s,%s,true,true)',(peer,self.plugin_id))
                cur.execute('INSERT INTO lele.child_plugin_configs(child_id,plugin_id,config,config_revision) VALUES(%s,%s,%s,1)',(peer,self.plugin_id,Jsonb({'message':'ok'})))
            self.service.transaction(peer_fixture)
            from lele_growth.plugins.policy import active_context
            other=self.service.transaction(lambda cur:active_context(cur,self.plugin_id,peer));other['actorId']=self.user_id
            r=handle_request(other,'connection/login','POST',{**self.body,'operationId':str(uuid.uuid4())});self.assertTrue(r['ok'],r)
            body={'operationId':str(uuid.uuid4()),'bindingRevision':1,'kind':'book','canonicalRequest':{'request':{},'details':{}}}
            self.bridge.handle(self.ctx,'operation.begin',body)
            with self.assertRaises(ApiError) as error:self.bridge.handle(other,'operation.begin',{**body,'operationId':str(uuid.uuid4())})
            self.assertEqual(error.exception.kind,'OPERATION_IN_PROGRESS')
            with self.assertRaises(ApiError):self.bridge.handle(other,'operation.get',{'operationId':body['operationId']})
            self.assertEqual(self.sent,[])

    def test_relogin_preserves_unresolved_receipt_but_cannot_dispatch_old_binding(self):
        with self.connected():
            body={'operationId':str(uuid.uuid4()),'bindingRevision':1,'kind':'book','canonicalRequest':{'request':{},'details':{}}}
            old=self.bridge.handle(self.ctx,'operation.begin',body)['data']['operation']
            result=handle_request(self.ctx,'connection/login','POST',{**self.body,'operationId':str(uuid.uuid4()),'bindingRevision':1})
            self.assertTrue(result['ok'],result)
            saved=self.bridge.handle(self.ctx,'operation.list',{})['data']['operations']
            self.assertEqual([row['operationId'] for row in saved],[body['operationId']])
            with self.assertRaises(ApiError) as error:self.bridge.handle(self.ctx,'operation.mark-dispatch',{**body,'expectedStageVersion':old['stageVersion']})
            self.assertEqual(error.exception.kind,'BINDING_CHANGED');self.assertEqual(self.sent,[])

class UpstreamWriteTests(unittest.TestCase):
    def client(self):
        self.session={'status':'connected','bindingRevision':1,'credentialId':'test-credential','userid':'42','token':'synthetic-bearer'}
        with patch('mison_booking.upstream.session',return_value=self.session):return Client({'childId':'test-child'})

    def test_fixed_mutation_protocol_and_business_response(self):
        import io
        from unittest.mock import Mock
        opener=Mock();opener.open.return_value=io.BytesIO(b'{"code":200,"data":[]}')
        client=self.client()
        with patch('mison_booking.upstream.urllib.request.build_opener',return_value=opener):
            client.mutate('onevoneAppointment',{'lesson_period':2,'courseware_id':'501,502'})
        request=opener.open.call_args.args[0]
        self.assertEqual(request.full_url,'https://mp.mison.cn/wechatapi/onevoneAppointment')
        self.assertEqual(json.loads(request.data),{'lesson_period':2,'courseware_id':'501,502'})
        self.assertEqual(request.get_header('Authorization'),'Bearer synthetic-bearer')
        opener.open.assert_called_once()
        with self.assertRaises(auth.AuthError):client.call('onevoneAppointment',{})
        with self.assertRaises(auth.AuthError):client.mutate('arbitraryEndpoint',{})

    def test_mutation_transport_failure_is_uncertain_and_never_retried(self):
        import io,http.client
        from unittest.mock import Mock
        for error in (TimeoutError(),http.client.IncompleteRead(b'partial')):
            opener=Mock();opener.open.side_effect=error
            with patch('mison_booking.upstream.urllib.request.build_opener',return_value=opener),self.assertRaises(auth.AuthError) as caught:
                self.client().mutate('onevoneAppointment',{})
            self.assertEqual(caught.exception.code,'RESULT_UNCERTAIN');opener.open.assert_called_once()
        opener=Mock();opener.open.return_value=io.BytesIO(b'<html>bad gateway</html>')
        with patch('mison_booking.upstream.urllib.request.build_opener',return_value=opener),self.assertRaises(auth.AuthError) as caught:
            self.client().mutate('onevoneAppointment',{})
        self.assertEqual(caught.exception.code,'RESULT_UNCERTAIN');opener.open.assert_called_once()

    def test_course_sort_recognizes_the_captured_business_code(self):
        import io
        from unittest.mock import Mock
        opener = Mock()
        opener.open.side_effect = [io.BytesIO(b'{"code":501}'), io.BytesIO(b'{"code":501}')]
        client = self.client()
        with patch('mison_booking.upstream.urllib.request.build_opener', return_value=opener):
            self.assertEqual(client.mutate('courseSort', {'cid': '9010,9002'})['code'], 501)
            with self.assertRaises(auth.AuthError) as rejected:
                client.mutate('onevoneAppointment', {})
        request = opener.open.call_args_list[0].args[0]
        self.assertEqual(request.full_url, 'https://mp.mison.cn/wechatapi/courseSort')
        self.assertEqual(json.loads(request.data), {'cid': '9010,9002'})
        self.assertEqual(rejected.exception.code, 'UPSTREAM_REJECTED')

    def test_business_rejection_is_sanitized_and_not_retried(self):
        import io
        from unittest.mock import Mock
        opener=Mock();opener.open.return_value=io.BytesIO(b'{"code":4001,"msg":"<b>conflict</b> synthetic-bearer"}')
        with patch('mison_booking.upstream.urllib.request.build_opener',return_value=opener),self.assertRaises(auth.AuthError) as caught:
            self.client().mutate('onevoneAppointment',{})
        self.assertEqual(caught.exception.code,'UPSTREAM_REJECTED');self.assertNotIn('synthetic-bearer',str(caught.exception));opener.open.assert_called_once()
