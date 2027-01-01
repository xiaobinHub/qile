"""Public book page contracts, using offline fixtures only."""

import sys
import unittest
from collections import OrderedDict
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
with patch.object(sys, 'path', [str(ROOT / 'plugins/zhishudali/backend'),
                                str(ROOT / 'packages/plugin-sdk-python/src'), *sys.path]):
    from zhishudali import bibliography, handle
    from zhishudali.upstream import LibraryError


NUMBER = '9787501611935'
PAGE = '/book/45e4db737850e6ed'
SECOND = '/book/7bcaafddee345640'
COVER = 'https://img.xiaohuasheng.cn/1/Book/20170314025506479.jpg'


def detail(number=NUMBER, words='59000', cover=COVER):
    return f'''<html><title>小朵朵和超级保姆 - 小花生</title>
<div class="pc_book_cover"><img src="{cover}"></div>
<div class="app_book_info margin_left15">
  <div><span>作者:</span><a>汤素兰 著</a></div>
  <div><span>出版社:</span>天天出版社</div>
  <div><span>出版时间:</span>2017-01</div>
  <div><span>页数:</span>176</div>
  <div><span>字数：</span>{words}</div>
  <div><span>ISBN:</span>{number}</div>
</div>
<div><span>字数:</span>1</div></html>'''.encode()


class BibliographyTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(bibliography, '_CACHE', OrderedDict()))
        self.fetch = self.enterContext(patch.object(bibliography, '_fetch'))

    def lookup(self, isbn=NUMBER):
        return handle(None, None, 'reading/lookup', 'POST', {'isbn': isbn})['items']

    def test_normalize_ten_digit_checksum_and_reject_inventory_codes(self):
        self.assertEqual(bibliography.normalize_isbn('0-8044 2957-x'), '9780804429573')
        self.assertEqual(bibliography.normalize_isbn('978 7-5016-1193-5'), NUMBER)
        for invalid in ('0-8044-2957-2', '9787501611939', '0000000000000', '1234567', '1' * 81, 1):
            with self.assertRaises(LibraryError):
                self.lookup(invalid)
        with self.assertRaises(LibraryError):
            handle(None, None, 'reading/lookup', 'POST', {'isbn': NUMBER, 'name': 'child'})
        with self.assertRaises(LibraryError):
            handle(None, None, 'reading/lookup', 'POST', {'isbn': NUMBER, 'refresh': 'true'})
        self.fetch.assert_not_called()

    def test_exact_detail_isbn_and_cover_cache(self):
        search = f'<a href="{PAGE}"></a><a href="{PAGE}"></a><a href="/book/1"></a><a href="{SECOND}"></a>'
        image = b'\xff\xd8\xff\x00\xff\xd9'
        self.fetch.side_effect = [search.encode(), detail(), image, detail('9787549119950')]
        item, = self.lookup()
        self.assertEqual(item, dict(title='小朵朵和超级保姆', isbn=NUMBER, author='汤素兰 著',
                         publisher='天天出版社', year='2017-01', pages=176, volume='', words=59000,
                         cover=bibliography.image_uri(image)))
        self.assertEqual(self.lookup('978 7-5016-1193-5'), [item])
        self.assertEqual([c.args[:2] for c in self.fetch.call_args_list], [
            (bibliography.WEB, '/search/book/1/' + NUMBER), (bibliography.WEB, PAGE),
            (bibliography.IMAGES, '/1/Book/20170314025506479.jpg?imageView2/2/w/200/h/280/q/75'),
            (bibliography.WEB, SECOND)])

    def test_dangdang_cover_from_xiaohuasheng_is_returned_and_cached(self):
        isbn = '9787559705587'
        path = '/Dangdang/Book/25263706-1_w_3.jpg'
        search = b'<a href="/book/b0b7ee93dd985acf"></a>'
        book = f'''<title>笨狼的故事 注音版: 笨狼和爸爸妈妈 - 小花生</title>
        <div class="pc_book_cover"><img src="https://img.xiaohuasheng.cn{path}"></div>
        <div class="app_book_info"><div>ISBN: {isbn}</div><div>字数: 71000</div></div>'''.encode()
        image = b'\xff\xd8\xff\x00\xff\xd9'
        self.fetch.side_effect = [search, book, image]
        with patch.object(bibliography.time, 'monotonic', return_value=0) as clock:
            item, = self.lookup(isbn)
            self.assertEqual(item['words'], 71000)
            self.assertEqual(item['cover'], bibliography.image_uri(image))
            self.assertEqual(self.fetch.call_args.args[:2],
                             (bibliography.IMAGES, path + '?imageView2/2/w/200/h/280/q/75'))
            clock.return_value = 3599
            self.assertEqual(self.lookup(isbn), [item])
            self.assertEqual(self.fetch.call_count, 3)

    def test_cover_sources_remain_restricted_to_known_xiaohuasheng_book_paths(self):
        for url in (
            'https://img.xiaohuasheng.cn.evil.test/Dangdang/Book/test.jpg',
            'http://img.xiaohuasheng.cn/Dangdang/Book/test.jpg',
            'https://img.xiaohuasheng.cn/Other/Book/test.jpg',
            'https://img.xiaohuasheng.cn/Dangdang/Book/../test.jpg',
            'https://img.xiaohuasheng.cn/Dangdang/Book/test.svg',
        ):
            with self.subTest(url=url):
                self.assertEqual(bibliography._thumbnail(url, 1), '')
        self.fetch.assert_not_called()

    def test_refresh_bypasses_miss_and_hit_and_keeps_last_success_on_error(self):
        search = f'<a href="{PAGE}"></a>'.encode()
        self.fetch.side_effect = [b'<div class="search_noresult"></div>', search, detail(cover=''),
                                  search, detail(words='60500', cover=''), TimeoutError()]

        def refresh():
            return handle(None, None, 'reading/lookup', 'POST', {'isbn': NUMBER, 'refresh': True})['items']

        self.assertEqual(self.lookup(), [])
        self.assertEqual(refresh()[0]['words'], 59000)
        self.assertEqual(refresh()[0]['words'], 60500)
        self.assertEqual(self.lookup()[0]['words'], 60500)
        with self.assertRaises(LibraryError):
            refresh()
        self.assertEqual(self.lookup()[0]['words'], 60500)
        self.assertEqual(self.fetch.call_count, 6)

    def test_multiple_choices_no_unknown_units_or_foreign_image(self):
        search = f'<a href="{PAGE}"></a><a href="{SECOND}"></a>'
        self.fetch.side_effect = [search.encode(), detail(words='0', cover='http://localhost/cover.jpg'),
                                  detail(words='5.9万', cover='https://img.xiaohuasheng.cn.evil.test/1/Book/a.jpg')]
        self.assertEqual([(item['words'], item['cover']) for item in self.lookup()], [(None, ''), (None, '')])
        self.assertEqual(self.fetch.call_count, 3)

    def test_no_results_and_failures_do_not_fabricate_book_or_cache_error(self):
        self.fetch.side_effect = [TimeoutError(), b'<html>Website changed</html>', b'<div class="search_noresult"></div>']
        for _ in range(2):
            with self.assertRaises(LibraryError) as caught:
                self.lookup()
            self.assertEqual(caught.exception.code, 'BOOK_UNAVAILABLE')
        self.assertEqual(self.lookup(), [])
        self.assertEqual(self.lookup(), [])
        self.assertEqual(self.fetch.call_count, 3)

    def test_failed_cover_returns_book_and_next_lookup_retries_then_caches(self):
        search = f'<a href="{PAGE}"></a>'.encode()
        image = b'\xff\xd8\xff\x00\xff\xd9'
        self.fetch.side_effect = [search, detail(), TimeoutError(), search, detail(), image]
        item, = self.lookup()
        self.assertEqual(item['cover'], '')
        self.assertEqual(item['words'], 59000)
        recovered, = self.lookup()
        self.assertEqual(recovered, item | {'cover': bibliography.image_uri(image)})
        self.assertEqual(self.lookup(), [recovered])
        self.assertEqual(self.fetch.call_count, 6)

    def test_missing_cover_is_cached_briefly_then_retried(self):
        search = f'<a href="{PAGE}"></a>'.encode()
        image = b'\xff\xd8\xff\x00\xff\xd9'
        self.fetch.side_effect = [search, detail(cover=''), search, detail(cover=COVER.replace('/1/', '/Douban/')), image]
        with patch.object(bibliography.time, 'monotonic', return_value=0) as clock:
            item, = self.lookup()
            self.assertEqual(item['cover'], '')
            clock.return_value = 119
            self.assertEqual(self.lookup(), [item])
            self.assertEqual(self.fetch.call_count, 2)
            clock.return_value = 120
            self.assertEqual(self.lookup(), [item | {'cover': bibliography.image_uri(image)}])
