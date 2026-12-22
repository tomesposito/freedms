import base64
import hashlib
import io
import json
import socket
import subprocess
import sys
from pathlib import Path
import tarfile
import tempfile
import time
import unittest
from email.message import Message
from unittest.mock import patch
import zipfile
import controller as c


SOURCE = 'a' * 40
CONFIG = {'repository': 'tomesposito/freedms', 'infrastructure': 'infra', 'configuration': 'config',
          'functionConfiguration': c.function_fingerprint({'Runtime': 'nodejs24.x', 'Architectures': ['arm64']}),
          'function': 'function', 'frontendBucket': 'frontend', 'webUrl': 'https://app.example.test', 'marketingUrl': 'https://example.test'}


def build_frontend_tar(files):
    web = io.BytesIO()
    with tarfile.open(fileobj=web, mode='w:gz') as archive:
        for name, content in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
    entries = [{'path': name, 'sha256': c.digest(data), 'size': len(data)} for name, data in files.items()]
    return web.getvalue(), entries


def marketing_contract():
    script = (
        'import {marketingDocuments, rootIcons, pwaFiles, pwaIconPattern} from '
        + json.dumps(Path(__file__).with_name('marketing.mjs').as_uri())
        + '; console.log(JSON.stringify({marketingDocuments, rootIcons, pwaFiles, pwaIconPattern: pwaIconPattern.source}));'
    )
    result = subprocess.run(['node', '--input-type=module', '-e', script], capture_output=True, text=True, check=True)
    return json.loads(result.stdout)


def package(directory):
    code = io.BytesIO()
    with zipfile.ZipFile(code, 'w') as archive:
        archive.writestr('lambda.cjs', 'exports.handler = async () => 1;')
    files = {'index.html': b'<html>test</html>', 'assets/main-12345678.js': b'console.log(1)', 'assets/logo-12345678.svg': b'<svg/>', 'marketing/index.html': b'<html>marketing</html>', 'marketing/assets/hero-12345678.png': b'image'}
    files.update({path: b'marketing content' for path in c.FRONTEND_DOCUMENTS})
    files['marketing/assets/og-image-12345678.jpg'] = b'marketing content'
    web_bytes, frontend_entries = build_frontend_tar(files)
    artifacts = {'api.zip': code.getvalue(), 'web.tar.gz': web_bytes}
    manifest = {'version': 2, 'repository': CONFIG['repository'], 'source': SOURCE, 'infrastructure': 'infra', 'configuration': 'config',
                'artifacts': {name: {'sha256': c.digest(data), 'size': len(data)} for name, data in artifacts.items()},
                'frontend': frontend_entries}
    raw = c.encode(manifest)
    for name, data in {**artifacts, 'release.json': raw}.items():
        (Path(directory) / name).write_bytes(data)
    return manifest, c.digest(raw), artifacts['api.zip'], files


class PackageTests(unittest.TestCase):
    def test_illustrated_help_inventory_and_count_limit(self):
        files = {path: b'document' for path in ['index.html', 'marketing/index.html', *c.FRONTEND_DOCUMENTS]}
        for size in (231, c.MAX_FRONTEND_FILES):
            while len(files) < size:
                files[f'marketing/assets/help-{len(files):020x}.png'] = b'screenshot'
            archive, entries = build_frontend_tar(files)
            self.assertEqual(c.frontend_files(archive, entries), files)
        files['marketing/assets/extra.png'] = b'extra'
        with self.assertRaisesRegex(RuntimeError, 'Invalid frontend inventory'):
            c.frontend_files(*build_frontend_tar(files))

    def test_operator_command_starts_without_shadowing_the_standard_library(self):
        result = subprocess.run([sys.executable, str(Path(__file__).with_name('release_operator.py')), '--help'], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('approve', result.stdout)

    def test_existing_asset_can_only_be_reused_with_identical_bytes(self):
        aws = c.Aws('test-bucket')
        with patch.object(aws, 'put', side_effect=c.CommandError('PreconditionFailed')), patch.object(aws, 'get', return_value=(b'original', 'etag')):
            aws.asset('assets/a.js', b'original', 'frontend', 'application/javascript')
            with self.assertRaisesRegex(RuntimeError, 'overwrite'):
                aws.asset('assets/a.js', b'different', 'frontend', 'application/javascript')

    def test_root_assets_are_rejected_before_deployment(self):
        entries = [{'path': path, 'size': 1, 'sha256': c.digest(b'x')}
                   for path in ['index.html', 'marketing/index.html', 'logo.svg']]
        with self.assertRaisesRegex(RuntimeError, 'Unsafe frontend path'):
            c.frontend_files(b'', entries)

    def test_icon_allowlist_does_not_allow_other_root_images_or_nested_icons(self):
        for path in ['favicon.gif', 'logo.png', 'marketing/logo.svg', 'nested/favicon.ico', 'marketing/favicon.ico/extra']:
            with self.subTest(path=path), self.assertRaisesRegex(RuntimeError, 'Unsafe frontend path'):
                c.frontend_files(b'', [{'path': name, 'size': 1, 'sha256': c.digest(b'x')} for name in ['index.html', path]])

    def test_icon_smoke_checks_bytes_and_content_types_on_both_hosts(self):
        files = {path: b'icon bytes' for path in c.ROOT_ICONS}
        def response(url, timeout):
            if '/api/' in url:
                raise c.urllib.error.HTTPError(url, 401 if url.endswith('/session') else 404, '', {}, None)
            prefix = 'marketing/' if url.startswith(CONFIG['marketingUrl'] + '/') else ''
            path = prefix + url.rsplit('/', 1)[1]
            result = io.BytesIO(files[path]); result.status = 200; result.geturl = lambda: url
            result.headers = Message(); result.headers['Content-Type'] = c.ROOT_ICONS[path]
            return result
        with patch('controller.urllib.request.urlopen', side_effect=response):
            c.smoke(CONFIG, files)
        def wrong_type(url, timeout):
            result = response(url, timeout)
            result.headers.replace_header('Content-Type', 'text/html')
            return result
        with patch('controller.urllib.request.urlopen', side_effect=wrong_type), self.assertRaisesRegex(RuntimeError, 'icon content type mismatch'):
            c.smoke(CONFIG, files)

    def test_unlisted_marketing_files_and_app_copies_are_rejected(self):
        for path in ['robots.txt', 'sitemap.xml', 'llms.txt', 'dms-cost.html', 'free-dealer-management-software.html', 'bhph.html', 'compare.html', 'paperwork.html', 'recon.html', 'states.html', 'switching.html', '404.html', 'marketing/unknown.html', 'marketing/assets/image.gif']:
            with self.subTest(path=path), self.assertRaisesRegex(RuntimeError, 'Unsafe frontend path'):
                c.frontend_files(b'', [{'path': name, 'size': 1, 'sha256': c.digest(b'x')} for name in ['index.html', path]])

    def test_pwa_smoke_requires_content_type_and_revalidation(self):
        files = {path: b'pwa bytes' for path in c.PWA_DOCUMENTS}
        def response(url, timeout):
            if '/api/' in url:
                raise c.urllib.error.HTTPError(url, 401 if url.endswith('/session') else 404, '', {}, None)
            path = url.removeprefix(CONFIG['webUrl'] + '/')
            result = io.BytesIO(files[path]); result.status = 200; result.geturl = lambda: url
            result.headers = Message(); result.headers['Content-Type'] = c.PWA_DOCUMENTS[path]
            result.headers['Cache-Control'] = 'no-store'
            return result
        with patch('controller.urllib.request.urlopen', side_effect=response):
            c.smoke(CONFIG, files)
        for header, value, error in [('Content-Type', 'text/plain', 'content type'),
                                     ('Cache-Control', 'public,max-age=31536000,immutable', 'cache policy')]:
            def bad_response(url, timeout):
                result = response(url, timeout); result.headers.replace_header(header, value); return result
            with self.subTest(header=header), patch('controller.urllib.request.urlopen', side_effect=bad_response), self.assertRaisesRegex(RuntimeError, error):
                c.smoke(CONFIG, files)

    def test_pwa_shell_and_icons_match_packager_allowlist(self):
        contract = marketing_contract()
        self.assertEqual(set(c.PWA_FILES), set(contract['pwaFiles']))
        self.assertEqual(c.PWA_ICON_PATTERN, contract['pwaIconPattern'].removeprefix('^').removesuffix('$').replace('\\/', '/'))
        files = {
            'index.html': b'<html>test</html>',
            'marketing/index.html': b'<html>marketing</html>',
            'assets/main-12345678.js': b'console.log(1)',
            'marketing/assets/hero-12345678.png': b'image',
            **{f'marketing/{name}': b'marketing content' for name in contract['marketingDocuments']},
            **{prefix + name: b'icon bytes' for prefix in ['', 'marketing/'] for name in contract['rootIcons']},
            **{name: f'pwa:{name}'.encode() for name in contract['pwaFiles']},
            'icons/icon-192.png': b'png192',
            'icons/maskable_512.png': b'png512',
        }
        archive, entries = build_frontend_tar(files)
        self.assertEqual(c.frontend_files(archive, entries), files)

    def test_pwa_rejects_marketing_copies_and_non_png_or_nested_icons(self):
        contract = marketing_contract()
        rejected = [
            *(f'marketing/{name}' for name in contract['pwaFiles']),
            'marketing/icons/icon-192.png',
            'icons/evil.svg',
            'icons/nested/icon-192.png',
            'icons/.png',
            'icons/icon.192.png',
            'nested/sw.js',
            'sw.js/extra',
        ]
        for path in rejected:
            with self.subTest(path=path), self.assertRaisesRegex(RuntimeError, 'Unsafe frontend path'):
                c.frontend_files(b'', [{'path': name, 'size': 1, 'sha256': c.digest(b'x')} for name in ['index.html', 'marketing/index.html', path]])

    def test_configuration_fingerprint_ignores_release_metadata_but_detects_authority_changes(self):
        original = {'Runtime': 'nodejs24.x', 'Role': 'original', 'Environment': {'Variables': {'TABLE_NAME': 'one'}}}
        self.assertEqual(c.function_fingerprint(original), c.function_fingerprint({**original, 'RevisionId': 'new'}))
        self.assertNotEqual(c.function_fingerprint(original), c.function_fingerprint({**original, 'Role': 'other'}))

    def test_valid_package_and_tampered_bytes(self):
        with tempfile.TemporaryDirectory() as d:
            manifest, digest, code, files = package(d)
            self.assertEqual(c.verify_package(d, SOURCE, digest, CONFIG), (manifest, code, files))
            (Path(d) / 'api.zip').write_bytes(b'changed')
            with self.assertRaisesRegex(RuntimeError, 'Artifact digest'):
                c.verify_package(d, SOURCE, digest, CONFIG)

    def test_identity_configuration_and_infrastructure_are_bound(self):
        with tempfile.TemporaryDirectory() as d:
            _, digest, _, _ = package(d)
            for source, checksum, config in [('b' * 40, digest, CONFIG), (SOURCE, '0' * 64, CONFIG),
                                             (SOURCE, digest, {**CONFIG, 'infrastructure': 'other'}),
                                             (SOURCE, digest, {**CONFIG, 'configuration': 'other'})]:
                with self.assertRaises(RuntimeError):
                    c.verify_package(d, source, checksum, config)

    def test_marketing_index_is_required_and_tampering_is_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            manifest, checksum, _, _ = package(d)
            manifest['frontend'] = [entry for entry in manifest['frontend'] if not entry['path'].startswith('marketing/')]
            with self.assertRaisesRegex(RuntimeError, 'Unexpected archive entries'):
                c.frontend_files((Path(d) / 'web.tar.gz').read_bytes(), manifest['frontend'])
            manifest, _, _, _ = package(d)
            next(entry for entry in manifest['frontend'] if entry['path'] == 'marketing/index.html')['sha256'] = '0' * 64
            with self.assertRaisesRegex(RuntimeError, 'digest mismatch'):
                c.frontend_files((Path(d) / 'web.tar.gz').read_bytes(), manifest['frontend'])

    def test_archive_rejects_traversal_symlinks_and_duplicate_names(self):
        entries = [{'path': 'index.html', 'size': 1, 'sha256': c.digest(b'x')}, {'path': 'assets/a.js', 'size': 1, 'sha256': c.digest(b'x')}]
        for names, link in [(['../index.html', 'assets/a.js'], False), (['index.html', 'assets/a.js'], True), (['index.html', 'index.html'], False)]:
            data = io.BytesIO()
            with tarfile.open(fileobj=data, mode='w:gz') as archive:
                for name in names:
                    info = tarfile.TarInfo(name)
                    if link:
                        info.type = tarfile.SYMTYPE
                        info.linkname = '/etc/passwd'
                        archive.addfile(info)
                    else:
                        info.size = 1
                        archive.addfile(info, io.BytesIO(b'x'))
            with self.assertRaises(RuntimeError):
                c.frontend_files(data.getvalue(), entries)

    def test_approval_rejects_expired_stale_and_different_releases(self):
        approval = {'source': SOURCE, 'manifest': 'digest', 'currentETag': 'etag', 'configuration': 'config', 'expiresAt': 1100}
        c.check_approval(approval, 'etag', 'config', SOURCE, 'digest', now=1000)
        for field, value in [('source', 'other'), ('manifest', 'other'), ('currentETag', 'old'), ('configuration', 'old'), ('expiresAt', 999), ('expiresAt', 999999)]:
            with self.assertRaises(RuntimeError):
                c.check_approval({**approval, field: value}, 'etag', 'config', SOURCE, 'digest', now=1000)


class SmokeTransportTests(unittest.TestCase):
    def ok_response(self, url, body):
        result = io.BytesIO(body)
        result.status = 200
        result.geturl = lambda: url
        result.headers = Message()
        return result

    def api_error(self, url):
        raise c.urllib.error.HTTPError(url, 401 if url.endswith('/session') else 404, '', {}, None)

    def test_one_off_connection_failure_is_retried_and_passes(self):
        files = {'index.html': b'app index'}
        calls = []
        def response(url, timeout):
            if '/api/' in url:
                self.api_error(url)
            calls.append(url)
            if len(calls) == 1:
                raise c.urllib.error.URLError(ConnectionResetError(104, 'reset by peer'))
            return self.ok_response(url, files['index.html'])
        with patch.object(c, 'SMOKE_RETRY_DELAY_SECONDS', 0), patch('controller.urllib.request.urlopen', side_effect=response):
            c.smoke(CONFIG, files)
        self.assertEqual(len(calls), 3)  # one failure, then both index variants pass

    def test_persistent_failure_reports_label_and_category_without_the_url(self):
        calls = []
        def response(url, timeout):
            calls.append(url)
            raise c.urllib.error.URLError(socket.gaierror(-2, 'Name or service not known'))
        with patch.object(c, 'SMOKE_RETRY_DELAY_SECONDS', 0), patch('controller.urllib.request.urlopen', side_effect=response):
            with self.assertRaises(RuntimeError) as caught:
                c.smoke(CONFIG, {'index.html': b'app index'})
        message = str(caught.exception)
        self.assertIn('app:index.html', message)
        self.assertIn('(dns)', message)
        self.assertNotIn('https://', message)
        self.assertNotIn('example.test', message)
        self.assertEqual(len(calls), c.SMOKE_ATTEMPTS)

    def test_incorrect_digest_is_not_retried_and_names_the_check(self):
        calls = []
        def response(url, timeout):
            if '/api/' in url:
                self.api_error(url)
            calls.append(url)
            return self.ok_response(url, b'different bytes')
        with patch.object(c, 'SMOKE_RETRY_DELAY_SECONDS', 0), patch('controller.urllib.request.urlopen', side_effect=response):
            with self.assertRaisesRegex(RuntimeError, 'Live frontend mismatch: app:index.html'):
                c.smoke(CONFIG, {'index.html': b'app index'})
        self.assertEqual(len(calls), 1)

    def test_certificate_verification_failure_is_not_retried(self):
        import ssl
        calls = []
        def response(url, timeout):
            calls.append(url)
            raise c.urllib.error.URLError(ssl.SSLCertVerificationError(1, 'self-signed certificate'))
        with patch.object(c, 'SMOKE_RETRY_DELAY_SECONDS', 0), patch('controller.urllib.request.urlopen', side_effect=response):
            with self.assertRaisesRegex(RuntimeError, r'app:index\.html \(tls\)'):
                c.smoke(CONFIG, {'index.html': b'app index'})
        self.assertEqual(len(calls), 1)

    def test_truncated_response_reports_label_and_truncated_category(self):
        import http.client
        class Truncated:
            status = 200
            headers = Message()
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def read(self):
                raise http.client.IncompleteRead(b'partial', 10)
        calls = []
        def response(url, timeout):
            if '/api/' in url:
                self.api_error(url)
            calls.append(url)
            result = Truncated()
            result.geturl = lambda: url
            return result
        with patch.object(c, 'SMOKE_RETRY_DELAY_SECONDS', 0), patch('controller.urllib.request.urlopen', side_effect=response):
            with self.assertRaisesRegex(RuntimeError, r'app:index\.html \(truncated\)'):
                c.smoke(CONFIG, {'index.html': b'app index'})
        self.assertEqual(len(calls), c.SMOKE_ATTEMPTS)

    def test_api_success_is_reported_once_and_never_masked_by_a_retry(self):
        calls = []
        def response(url, timeout):
            if '/api/' in url:
                calls.append(url)
                return self.ok_response(url, b'{}')
            return self.ok_response(url, b'app index')
        with patch.object(c, 'SMOKE_RETRY_DELAY_SECONDS', 0), patch('controller.urllib.request.urlopen', side_effect=response):
            with self.assertRaisesRegex(RuntimeError, 'Unauthenticated API unexpectedly succeeded: api:session'):
                c.smoke(CONFIG, {'index.html': b'app index'})
        self.assertEqual(len(calls), 1)

    def test_api_transport_failure_reports_its_own_label_and_category(self):
        calls = []
        def response(url, timeout):
            if '/api/' in url:
                calls.append(url)
                raise c.urllib.error.URLError(TimeoutError('timed out'))
            return self.ok_response(url, b'app index')
        with patch.object(c, 'SMOKE_RETRY_DELAY_SECONDS', 0), patch('controller.urllib.request.urlopen', side_effect=response):
            with self.assertRaisesRegex(RuntimeError, r'api:session \(timeout\)'):
                c.smoke(CONFIG, {'index.html': b'app index'})
        self.assertEqual(len(calls), c.SMOKE_ATTEMPTS)


class FakeAws:
    def __init__(self):
        self.code = b'old code'
        self.revision = 1
        self.rows = {}
        self.seq = 0
        self.fail_rollback = False
        self.fail_assets = False
        self.updates = []
        self.current = {'source': 'old', 'codeSha256': base64.b64encode(hashlib.sha256(self.code).digest()).decode(), 'indexSha256': c.digest(b'old index'), 'marketingIndexSha256': c.digest(b'old marketing')}
        self.current['marketingDocumentsSha256'] = {path: c.digest(b'old ' + path.encode()) for path in c.FRONTEND_DOCUMENTS}
        self.put('config.json', c.encode(CONFIG))
        self.etag = self.put('state/current.json', c.encode(self.current))
        self.put('index.html', b'old index', bucket='frontend')
        self.put('marketing/index.html', b'old marketing', bucket='frontend')
        for path in c.FRONTEND_DOCUMENTS:
            self.put(path, b'old ' + path.encode(), bucket='frontend')

    def get(self, key, bucket=None):
        return self.rows[(bucket, key)]

    def put(self, key, data, bucket=None, etag=None, create=False, **kwargs):
        old = self.rows.get((bucket, key))
        if (create and old) or (etag and (not old or etag != old[1])):
            raise RuntimeError('Conditional write refused')
        self.seq += 1
        self.rows[(bucket, key)] = (data, str(self.seq))
        return str(self.seq)

    def asset(self, path, data, bucket, content_type):
        if self.fail_assets:
            raise RuntimeError('Asset failed')
        self.put(path, data, bucket=bucket)

    def remove_lock(self, etag):
        assert self.get('state/lock.json')[1] == etag
        del self.rows[(None, 'state/lock.json')]

    def call(self, *args):
        if args[:2] == ('lambda', 'get-function'):
            return {'Configuration': {'State': 'Active', 'LastUpdateStatus': 'Successful', 'Runtime': 'nodejs24.x', 'Architectures': ['arm64'],
                                      'CodeSha256': base64.b64encode(hashlib.sha256(self.code).digest()).decode(), 'RevisionId': str(self.revision)},
                    'Code': {'Location': 'https://example.test/old.zip'}}
        if args[:2] == ('lambda', 'wait'):
            return {}
        if args[:2] == ('lambda', 'update-function-code'):
            if self.fail_rollback and self.updates:
                raise RuntimeError('Rollback failed')
            assert args[args.index('--revision-id') + 1] == str(self.revision)
            self.code = Path(args[args.index('--zip-file') + 1].removeprefix('fileb://')).read_bytes()
            self.updates.append(self.code)
            self.revision += 1
            return {'CodeSha256': base64.b64encode(hashlib.sha256(self.code).digest()).decode()}
        raise AssertionError(args)


class PromotionTests(unittest.TestCase):
    def test_pwa_updates_are_snapshotted_mutable_documents(self):
        aws = FakeAws()
        with patch.object(aws, 'put', wraps=aws.put) as put, patch.object(aws, 'asset', wraps=aws.asset) as asset:
            record = self.run_release(aws)
        for path, mime in c.PWA_DOCUMENTS.items():
            self.assertEqual(aws.get('history/test-run/frontend/' + path)[0], b'old ' + path.encode())
            self.assertEqual(record['marketingDocumentsSha256'][path], c.digest(b'marketing content'))
            self.assertTrue(any(call.args == (path, b'marketing content') and call.kwargs.get('content_type') == mime
                                and call.kwargs.get('etag') for call in put.call_args_list))
            self.assertFalse(any(call.args[0] == path for call in asset.call_args_list))

    def run_release(self, aws, smoke_error=False):
        with tempfile.TemporaryDirectory() as d:
            manifest, digest, code, files = package(d)
            approval = {'source': SOURCE, 'manifest': digest, 'currentETag': aws.etag, 'configuration': c.digest(c.encode(CONFIG)), 'expiresAt': time.time() + 3600}
            aws.put(f'approvals/{SOURCE}-{digest}.json', c.encode(approval))
            with patch('controller.urllib.request.urlopen', return_value=io.BytesIO(b'old code')), patch('controller.smoke', side_effect=RuntimeError('Smoke failed') if smoke_error else None):
                return c.promote(aws, CONFIG, aws.current, aws.etag, c.digest(c.encode(CONFIG)), SOURCE, digest, manifest, code, files, 'test-run')

    def test_asset_failure_stops_before_switching_the_live_release(self):
        aws = FakeAws()
        with patch.object(aws, 'asset', side_effect=RuntimeError('Asset mismatch')):
            with self.assertRaisesRegex(RuntimeError, 'Asset mismatch'):
                self.run_release(aws)
        self.assertEqual(aws.code, b'old code')
        self.assertEqual(aws.get('index.html', 'frontend')[0], b'old index')
        self.assertNotIn((None, 'state/lock.json'), aws.rows)

    def test_success_records_exact_source_and_clears_lock(self):
        aws = FakeAws()
        record = self.run_release(aws)
        self.assertEqual(record['source'], SOURCE)
        self.assertNotIn((None, 'state/lock.json'), aws.rows)
        self.assertIn((None, 'history/test-run/api.zip'), aws.rows)
        self.assertIn((None, 'history/test-run/marketing.html'), aws.rows)
        self.assertEqual(record['marketingIndexSha256'], c.digest(aws.get('marketing/index.html', 'frontend')[0]))
        for path in c.FRONTEND_DOCUMENTS:
            self.assertEqual(record['marketingDocumentsSha256'][path], c.digest(aws.get(path, 'frontend')[0]))
            self.assertEqual(aws.get('history/test-run/frontend/' + path)[0], b'old ' + path.encode())
        self.assertNotEqual(aws.get('state/current.json')[1], aws.etag)

    def test_marketing_documents_are_mutable_and_assets_have_correct_content_types(self):
        aws = FakeAws()
        etags = {path: aws.get(path, 'frontend')[1] for path in c.FRONTEND_DOCUMENTS}
        with patch.object(aws, 'put', wraps=aws.put) as put, patch.object(aws, 'asset', wraps=aws.asset) as asset:
            self.run_release(aws)
        self.assertEqual(aws.get('marketing/robots.txt', 'frontend')[0], b'marketing content')
        for path, content_type in c.FRONTEND_DOCUMENTS.items():
            put.assert_any_call(path, b'marketing content', bucket='frontend', etag=etags[path], content_type=content_type)
            self.assertFalse(any(call.args[0] == path for call in asset.call_args_list))
        asset.assert_any_call('marketing/assets/og-image-12345678.jpg', b'marketing content', 'frontend', 'image/jpeg')

    def test_smoke_failure_restores_application_and_consumes_approval(self):
        aws = FakeAws()
        with patch('controller.smoke', side_effect=[RuntimeError('Smoke failed'), None]):
            # run_release's patch is replaced below to exercise the recovery success path.
            with tempfile.TemporaryDirectory() as d:
                manifest, digest, code, files = package(d)
                aws.put(f'approvals/{SOURCE}-{digest}.json', c.encode({'source': SOURCE, 'manifest': digest, 'currentETag': aws.etag,
                    'configuration': c.digest(c.encode(CONFIG)), 'expiresAt': time.time() + 3600}))
                with patch('controller.urllib.request.urlopen', return_value=io.BytesIO(b'old code')):
                    with self.assertRaisesRegex(RuntimeError, 'Smoke failed'):
                        c.promote(aws, CONFIG, aws.current, aws.etag, c.digest(c.encode(CONFIG)), SOURCE, digest, manifest, code, files, 'test-run')
        self.assertEqual(aws.code, b'old code')
        self.assertEqual(aws.get('index.html', 'frontend')[0], b'old index')
        self.assertEqual(aws.get('marketing/index.html', 'frontend')[0], b'old marketing')
        for path in c.FRONTEND_DOCUMENTS:
            self.assertEqual(aws.get(path, 'frontend')[0], b'old ' + path.encode())
        self.assertNotIn((None, 'state/lock.json'), aws.rows)
        self.assertNotEqual(aws.get('state/current.json')[1], aws.etag)

    def test_failed_recovery_preserves_durable_lock_and_snapshot(self):
        aws = FakeAws()
        aws.fail_rollback = True
        with self.assertRaisesRegex(RuntimeError, 'Rollback failed'):
            self.run_release(aws, smoke_error=True)
        self.assertIn((None, 'state/lock.json'), aws.rows)
        self.assertIn((None, 'history/test-run/snapshot.json'), aws.rows)

    def test_existing_lock_blocks_without_any_application_update(self):
        aws = FakeAws()
        aws.put('state/lock.json', b'other run')
        with self.assertRaisesRegex(RuntimeError, 'Conditional write'):
            self.run_release(aws)
        self.assertEqual(aws.updates, [])
        self.assertEqual(aws.get('state/lock.json')[0], b'other run')

    def test_external_code_change_is_never_overwritten_by_recovery(self):
        aws = FakeAws()
        original_call = aws.call
        def call(*args):
            if args[:2] == ('lambda', 'get-function') and aws.updates:
                aws.code = b'external operator change'
            return original_call(*args)
        with patch.object(aws, 'call', side_effect=call):
            with self.assertRaisesRegex(RuntimeError, 'Unrecognized code change'):
                self.run_release(aws)
        self.assertEqual(aws.code, b'external operator change')
        self.assertEqual(len(aws.updates), 1)
        self.assertIn((None, 'state/lock.json'), aws.rows)

    def test_asset_failure_leaves_current_application_untouched(self):
        aws = FakeAws()
        aws.fail_assets = True
        with self.assertRaisesRegex(RuntimeError, 'Asset failed'):
            self.run_release(aws)
        self.assertEqual(aws.updates, [])
        self.assertEqual(aws.get('index.html', 'frontend')[0], b'old index')
        self.assertEqual(aws.get('marketing/index.html', 'frontend')[0], b'old marketing')
        self.assertNotIn((None, 'state/lock.json'), aws.rows)

    def test_marketing_drift_blocks_before_application_writes(self):
        aws = FakeAws()
        aws.put('marketing/index.html', b'external edit', bucket='frontend')
        with self.assertRaisesRegex(RuntimeError, 'marketing site differs'):
            self.run_release(aws)
        self.assertEqual(aws.updates, [])
        self.assertEqual(aws.get('marketing/index.html', 'frontend')[0], b'external edit')
        self.assertNotIn((None, 'state/lock.json'), aws.rows)

    def test_marketing_document_drift_blocks_before_application_writes(self):
        aws = FakeAws()
        aws.put('marketing/robots.txt', b'external edit', bucket='frontend')
        with self.assertRaisesRegex(RuntimeError, 'frontend document differs'):
            self.run_release(aws)
        self.assertEqual(aws.updates, [])
        self.assertEqual(aws.get('marketing/robots.txt', 'frontend')[0], b'external edit')
        self.assertNotIn((None, 'state/lock.json'), aws.rows)

    def test_new_document_paths_require_an_operator_baseline(self):
        aws = FakeAws()
        del aws.current['marketingDocumentsSha256']['favicon.ico']
        aws.etag = aws.put('state/current.json', c.encode(aws.current))
        with self.assertRaisesRegex(RuntimeError, 'operator baseline migration'):
            self.run_release(aws)
        self.assertEqual(aws.updates, [])
        self.assertNotIn((None, 'state/lock.json'), aws.rows)

    def test_partial_document_write_failure_restores_all_documents(self):
        aws = FakeAws()
        original = aws.put
        def put(key, data, **kwargs):
            if key == 'marketing/sitemap.xml' and kwargs.get('bucket') == 'frontend' and data == b'marketing content':
                raise RuntimeError('Document write failed')
            return original(key, data, **kwargs)
        with patch.object(aws, 'put', side_effect=put):
            with self.assertRaisesRegex(RuntimeError, 'Document write failed'):
                self.run_release(aws)
        self.assertEqual(aws.code, b'old code')
        for path in c.FRONTEND_DOCUMENTS:
            self.assertEqual(aws.get(path, 'frontend')[0], b'old ' + path.encode())
        self.assertEqual(aws.get('index.html', 'frontend')[0], b'old index')
        self.assertNotIn((None, 'state/lock.json'), aws.rows)
        self.assertNotEqual(aws.get('state/current.json')[1], aws.etag)

    def test_document_race_is_not_overwritten_and_preserves_recovery_lock(self):
        aws = FakeAws()
        original = aws.put
        def put(key, data, **kwargs):
            if key == 'marketing/robots.txt' and kwargs.get('bucket') == 'frontend' and data == b'marketing content':
                original(key, b'external document edit', bucket='frontend')
            return original(key, data, **kwargs)
        with patch.object(aws, 'put', side_effect=put):
            with self.assertRaisesRegex(RuntimeError, 'Unrecognized frontend document change'):
                self.run_release(aws)
        self.assertEqual(aws.get('marketing/robots.txt', 'frontend')[0], b'external document edit')
        self.assertEqual(len(aws.updates), 1)
        self.assertIn((None, 'state/lock.json'), aws.rows)
        self.assertIn((None, 'history/test-run/snapshot.json'), aws.rows)

    def test_external_marketing_change_is_never_overwritten_by_recovery(self):
        aws = FakeAws()
        original_get = aws.get
        def get(key, bucket=None):
            if key == 'marketing/index.html' and bucket == 'frontend' and aws.updates:
                aws.put(key, b'external marketing edit', bucket=bucket)
            return original_get(key, bucket)
        with patch.object(aws, 'get', side_effect=get):
            with self.assertRaisesRegex(RuntimeError, 'Unrecognized marketing change'):
                self.run_release(aws)
        self.assertEqual(aws.get('marketing/index.html', 'frontend')[0], b'external marketing edit')
        self.assertEqual(len(aws.updates), 1)
        self.assertIn((None, 'state/lock.json'), aws.rows)


if __name__ == '__main__':
    unittest.main()
