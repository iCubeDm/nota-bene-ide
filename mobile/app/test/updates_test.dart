import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/notify/visible.dart';
import 'package:nb_app/update/releases.dart';
import 'package:nb_app/update/updates.dart';

import 'support/updates.dart';

Future<void> until(bool Function() done) async {
  for (var i = 0; i < 400 && !done(); i++) {
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
  expect(done(), isTrue, reason: 'timed out');
}

void main() {
  late Directory dir;
  late FakeReleases gh;
  late FakeUpdatePlatform android;
  late AppVisible visible;
  late DateTime now;
  setUp(() async {
    dir = await Directory.systemTemp.createTemp('nb-update-');
    gh = FakeReleases();
    android = FakeUpdatePlatform(dir.path);
    visible = AppVisible.test();
    now = DateTime(2026, 12, 31, 12);
  });
  tearDown(() => dir.delete(recursive: true));

  Updates updates() {
    final u = Updates(
      build: 870,
      visible: visible,
      releases: gh,
      platform: android,
      clock: () => now,
    );
    addTearDown(u.dispose);
    return u;
  }

  List<String> files() => [
    for (final f in dir.listSync()) f.uri.pathSegments.last,
  ];

  test('looks when it opens and comes back, at most hourly', () async {
    gh.release = releaseOf(870);
    final u = updates();
    await until(() => gh.asked == 1);
    expect((u.newer, u.step), (null, UpdateStep.none));
    void away() {
      visible.visible = false;
      visible.visible = true;
    }

    away();
    expect(gh.asked, 1);
    now = now.add(const Duration(hours: 1));
    gh.release = releaseOf(872);
    away();
    await until(() => u.newer == 872);
    expect(u.step, UpdateStep.available);
  });

  test('asked by hand it says there is none, or that it cannot tell', () async {
    final u = updates();
    await until(() => gh.asked == 1);
    await u.check(byHand: true);
    expect(u.step, UpdateStep.current);
    gh.release = null;
    gh.fails = true;
    await u.check(byHand: true);
    expect(u.step, UpdateStep.unknown);
    // by itself it says nothing
    now = now.add(const Duration(hours: 2));
    gh.fails = false;
    await u.check(byHand: true);
    gh.fails = true;
    await u.check();
    expect(u.step, UpdateStep.current);
  });

  test('downloads, clears older files and hands the APK over', () async {
    File('${dir.path}/860.apk').writeAsStringSync('old');
    gh.release = releaseOf(872);
    final u = updates();
    await until(() => u.newer == 872);
    await u.update();
    expect(u.step, UpdateStep.ready);
    expect(u.progress, 1);
    expect(files(), ['872.apk']);
    expect(android.installs, [('${dir.path}/872.apk', 'sum872')]);
    // the installer was dismissed: again, without a download
    await u.update();
    expect(gh.downloads, 1);
    expect(android.installs, hasLength(2));
  });

  test(
    'without the permission: Android\'s switch, then on once back',
    () async {
      gh.release = releaseOf(872);
      android.may = false;
      final u = updates();
      await until(() => u.newer == 872);
      await u.update();
      expect(android.settings, 1);
      expect(android.installs, isEmpty);
      visible.visible = false;
      android.may = true;
      visible.visible = true;
      await until(() => android.installs.length == 1);
      expect((gh.downloads, android.settings), (1, 1));
    },
  );

  test('came back without allowing it: nothing opens by itself', () async {
    gh.release = releaseOf(872);
    android.may = false;
    final u = updates();
    await until(() => u.newer == 872);
    await u.update();
    visible.visible = false;
    visible.visible = true;
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(android.settings, 1);
    expect(android.installs, isEmpty);
    expect(u.step, UpdateStep.ready);
  });

  test('a download that breaks, a damaged file: failed, then anew', () async {
    gh
      ..release = releaseOf(872)
      ..breaks = true;
    final u = updates();
    await until(() => u.newer == 872);
    await u.update();
    expect(u.step, UpdateStep.failed);
    expect(files(), isNot(contains('872.apk')));
    gh.breaks = false;
    android.damaged = true;
    await u.update();
    expect(u.step, UpdateStep.failed);
    expect(files(), isEmpty);
    android.damaged = false;
    await u.update();
    expect((u.step, gh.downloads), (UpdateStep.ready, 3));
  });

  group('GitHub', () {
    late HttpServer server;
    late Object? answer;
    setUp(() async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((q) async {
        if (q.uri.path == '/moved') {
          await q.response.redirect(Uri.parse('/apk'));
        } else if (q.uri.path == '/apk') {
          q.response.add(List.filled(100000, 7));
          await q.response.close();
        } else {
          q.response.statusCode = answer == null ? 403 : 200;
          q.response.write(jsonEncode(answer));
          await q.response.close();
        }
      });
    });
    tearDown(() => server.close(force: true));
    Uri at(String path) => Uri.parse('http://127.0.0.1:${server.port}$path');
    Map<String, Object?> release(
      String tag, {
      String? digest,
      bool draft = false,
    }) => {
      'tag_name': tag,
      'draft': draft,
      'assets': [
        {
          'name': '$tag.txt',
          'browser_download_url': '${at('/no')}',
          'size': 1,
          'digest': null,
        },
        {
          'name': '$tag.apk',
          'browser_download_url': '${at('/moved')}',
          'size': 100000,
          'digest': digest ?? 'sha256:ab',
        },
      ],
    };

    test('the app\'s highest build, not the computer\'s releases', () async {
      answer = [
        release('v2.5.0'),
        release('app-99'),
        release('app-900', draft: true),
        release('app-871'),
        release('app-872', digest: 'md5:x'),
        release('app-870'),
      ];
      final r = (await GitHubReleases(at('/releases')).newest())!;
      expect((r.build, r.size, r.sha256), (871, 100000, 'ab'));
      final to = File('${dir.path}/x');
      var got = 0;
      await GitHubReleases().download(r, to, (n) => got = n);
      expect((got, await to.length()), (100000, 100000));
    });

    test('none, or no answer', () async {
      answer = [release('v2.5.0')];
      expect(await GitHubReleases(at('/releases')).newest(), isNull);
      answer = null;
      await expectLater(
        GitHubReleases(at('/releases')).newest(),
        throwsA(isA<HttpException>()),
      );
    });
  });
}
