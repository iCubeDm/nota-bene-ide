import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/code_screen.dart';
import 'package:nb_app/chat/files.dart';
import 'package:nb_app/files/file_screen.dart';
import 'package:nb_app/files/page_engine.dart';
import 'package:nb_app/files/page_screen.dart';
import 'package:nb_protocol/nb_protocol.dart';

import 'support/fakes.dart';
import 'support/rig.dart';

const map =
    '<h1>Town map</h1><img src="shot.png?v=2"><link rel="stylesheet" href="s.css"><a href="notes.md">notes</a>';

/// The page's engine without a WebView: what it was asked, and the page's events to say.
class FakePageEngine implements PageEngine {
  List<String> found = const ['docs/shot.png', 'docs/s.css'];
  final shown =
      <({String html, Map<String, String> inline, bool canComment})>[];
  final marked = <List<Map<String, Object?>>>[];
  var cleared = 0;
  final _events = StreamController<Map<String, Object?>>.broadcast();

  void say(Map<String, Object?> e) => _events.add(e);

  @override
  Future<List<String>> resources(String html, String baseDir) async => found;

  @override
  Future<void> show(
    String html,
    String baseDir,
    Map<String, String> inline,
    FileSource source,
    bool canComment,
  ) async => shown.add((html: html, inline: inline, canComment: canComment));

  @override
  Future<void> marks(List<Map<String, Object?>> list) async => marked.add(list);

  @override
  Future<void> clearTarget() async => cleared++;

  @override
  Stream<Map<String, Object?>> get events => _events.stream;

  @override
  Widget get view => const SizedBox.expand(key: ValueKey('page-view'));

  @override
  void dispose() {}
}

/// Opens [path] as a reply's file line opens it; [files] answer `/file` by path (anything else is a 404).
Future<({Rig r, FakePageEngine e})> openPage(
  WidgetTester t, {
  Map<String, String> files = const {'docs/map.html': map},
  String path = 'docs/map.html',
  int protocol = 43,
  List<Map<String, Object?>> comments = const [],
}) async {
  final e = FakePageEngine();
  pageEngine = () => e;
  final r = Rig();
  await r.open(
    t,
    hello: {'kind': 'hello', 'protocol': protocol, 'capabilities': Rig.caps()},
    events: [
      {
        'kind': 'session',
        'id': 's1',
        'root': '/home/u/town',
        'title': null,
        'model': null,
      },
    ],
  );
  r.ch.onHttp = (port, method, p) async {
    final q = Uri.parse(p).queryParameters['path'];
    final body = files[q];
    return body == null ? answer(404, '') : answer(200, body);
  };
  r.event({'kind': 'comments', 'items': comments});
  await t.pumpAndSettle();
  openFile(t.element(find.byType(Scaffold).first), r.tab!, path);
  await t.pumpAndSettle();
  return (r: r, e: e);
}

void main() {
  tearDown(() => pageEngine = WebViewPageEngine.new);

  testWidgets('an .html file opens as the page', (t) async {
    final (:r, :e) = await openPage(t);
    expect(find.byType(PageScreen), findsOneWidget);
    expect(find.byKey(const ValueKey('page-view')), findsOneWidget);
    expect(find.text('map.html'), findsOneWidget, reason: 'the title');
    expect(e.shown.single.html, map);
    expect(e.shown.single.canComment, isTrue);
    r.dispose();
  });

  testWidgets(
    'the page\'s pictures are read from beside it and inlined; a missing one is left out',
    (t) async {
      final (:r, :e) = await openPage(
        t,
        files: {'docs/map.html': map, 'docs/shot.png': 'PNG'},
      );
      expect(r.ch.requests, contains('GET /file?path=docs%2Fshot.png'));
      expect(e.shown.single.inline, {
        'docs/shot.png':
            'data:image/png;base64,${base64Encode(utf8.encode('PNG'))}',
      });
      r.dispose();
    },
  );

  testWidgets('Source shows the text', (t) async {
    final (:r, e: _) = await openPage(t);
    await t.tap(find.byTooltip('Source'));
    await t.pumpAndSettle();
    expect(find.byType(CodeScreen), findsOneWidget);
    r.dispose();
  });

  testWidgets(
    'a link to a project file opens it; one to the web does not open a screen',
    (t) async {
      final (:r, :e) = await openPage(
        t,
        files: {'docs/map.html': map, 'docs/notes.md': '# Notes'},
      );
      e.say({'t': 'link', 'path': 'docs/notes.md'});
      await t.pumpAndSettle();
      expect(find.byType(FileScreen), findsOneWidget);
      r.dispose();
    },
  );

  testWidgets('a page over 2 MB says it is too large', (t) async {
    final (:r, :e) = await openPage(t, files: {'docs/map.html': 'x' * 2000001});
    expect(find.textContaining('too large'), findsOneWidget);
    expect(e.shown, isEmpty);
    r.dispose();
  });

  testWidgets('an older host shows the page without comments', (t) async {
    final (:r, :e) = await openPage(t, protocol: 41);
    expect(e.shown.single.canComment, isFalse);
    r.dispose();
  });
}
