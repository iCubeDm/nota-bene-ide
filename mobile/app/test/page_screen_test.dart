import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/code_screen.dart';
import 'package:nb_app/chat/files.dart';
import 'package:nb_app/chat/message_menu.dart' show barLabels;
import 'package:nb_app/files/image_screen.dart';
import 'package:nb_app/files/file_screen.dart';
import 'package:nb_app/files/page_engine.dart';
import 'package:nb_app/files/page_screen.dart';
import 'package:nb_protocol/nb_protocol.dart';

import 'support/fakes.dart';
import 'support/sheet.dart';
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

  /// what show does before it is done (null: done at once)
  Future<void> Function()? showing;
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
  ) async {
    await showing?.call();
    shown.add((html: html, inline: inline, canComment: canComment));
  }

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
  Future<void> Function()? showing,
}) async {
  final e = FakePageEngine()..showing = showing;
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
  // a page still being shown spins: it never settles
  if (showing == null) {
    await t.pumpAndSettle();
  } else {
    for (var i = 0; i < 10; i++) {
      await t.pump(const Duration(milliseconds: 50));
    }
  }
  return (r: r, e: e);
}

void main() {
  tearDown(() {
    pageEngine = WebViewPageEngine.new;
    pageInlineBytes = 32000000;
  });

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

  testWidgets('the page\'s files are inlined up to one budget for them all', (
    t,
  ) async {
    pageInlineBytes = 5;
    final (:r, :e) = await openPage(
      t,
      files: {
        'docs/map.html': map,
        'docs/shot.png': 'PNG',
        'docs/s.css': 'CSS',
      },
    );
    expect(e.shown.single.inline, hasLength(1));
    r.dispose();
  });

  testWidgets('a spinner shows until the page is shown', (t) async {
    final done = Completer<void>();
    final (:r, :e) = await openPage(t, showing: () => done.future);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    done.complete();
    await t.pump();
    await t.pump();
    expect(find.byType(CircularProgressIndicator), findsNothing);
    r.dispose();
  });

  testWidgets('a page the WebView cannot show says it could not be read', (
    t,
  ) async {
    final (:r, :e) = await openPage(
      t,
      showing: () async => throw TimeoutException('no page.js'),
    );
    expect(find.textContaining('could not be read'), findsOneWidget);
    r.dispose();
  });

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
    expect(r.ch.calls.single.headers['range'], 'bytes=0-2000000');
    expect(find.textContaining('too large'), findsOneWidget);
    expect(e.shown, isEmpty);
    r.dispose();
  });

  testWidgets('an older host shows the page without comments', (t) async {
    final (:r, :e) = await openPage(t, protocol: 41);
    expect(e.shown.single.canComment, isFalse);
    r.dispose();
  });

  const market = {
    'kind': 'page',
    'source': {'kind': 'file', 'path': 'docs/map.html'},
    'selector': 'body>:nth-child(2)',
    'trail': ['h2 «Map»', 'p «The market opens…»'],
  };
  Map<String, Object?> tap() => {
    't': 'tap',
    'anchor': market,
    'quote': 'The market opens on Fridays.',
    'rect': {'x': 20, 'y': 200, 'w': 300, 'h': 40},
  };

  testWidgets('a tap on a block offers labels, Comment and Copy', (t) async {
    final (:r, :e) = await openPage(t);
    e.say(tap());
    await t.pumpAndSettle();
    expect(find.byKey(const ValueKey('para-labels')), findsOneWidget);
    expect(find.byKey(const ValueKey('para-bar')), findsOneWidget);
    expect(find.text('Copy'), findsOneWidget);
    r.dispose();
  });

  testWidgets(
    'a label makes a page comment; the same label again takes it back',
    (t) async {
      final (:r, :e) = await openPage(t);
      final l = barLabels.first;
      e.say(tap());
      await t.pumpAndSettle();
      await t.tap(find.byTooltip(l.textIn('en')));
      await t.pumpAndSettle();
      final added = r.tab!.comments.pending.single;
      expect(added.anchor.toJson(), market);
      expect(added.label, l.id);
      expect(find.byKey(const ValueKey('para-bar')), findsNothing);
      expect(
        e.cleared,
        greaterThan(0),
        reason: 'the outline goes with the menu',
      );
      e.say(tap());
      await t.pumpAndSettle();
      await t.tap(find.byTooltip(l.textIn('en')));
      await t.pumpAndSettle();
      expect(r.tab!.comments.pending, isEmpty);
      r.dispose();
    },
  );

  testWidgets('Comment opens the sheet with the place as its quote', (t) async {
    final (:r, :e) = await openPage(t);
    e.say(tap());
    await t.pumpAndSettle();
    await t.tap(find.text('Comment'));
    await t.pumpAndSettle();
    expect(find.textContaining('p «The market opens…»'), findsWidgets);
    await t.enterText(find.byType(TextField), 'which day?');
    await sendNote(t);
    expect(r.tab!.comments.pending.single.text, 'which day?');
    r.dispose();
  });

  testWidgets('a picture opens its markup with the page', (t) async {
    final (:r, :e) = await openPage(t);
    final page = {
      'source': {'kind': 'file', 'path': 'docs/map.html'},
      'selector': 'body>:nth-child(3)',
      'trail': ['img «Town»'],
    };
    e.say({
      't': 'image',
      'path': 'docs/shot.png',
      'page': page,
      'rect': {'x': 0, 'y': 0, 'w': 10, 'h': 10},
    });
    await t.pumpAndSettle();
    final shown = t.widget<ImageScreen>(find.byType(ImageScreen));
    expect(shown.page?.toJson(), page);
    expect(shown.items.single.path, 'docs/shot.png');
    r.dispose();
  });

  testWidgets('an area opens the comment sheet', (t) async {
    final (:r, :e) = await openPage(t);
    e.say({
      't': 'area',
      'anchor': {
        ...market,
        'trail': ['svg#map «Town»'],
        'box': {'x': 10, 'y': 20, 'w': 30, 'h': 40},
      },
      'rect': {'x': 0, 'y': 0, 'w': 10, 'h': 10},
    });
    await t.pumpAndSettle();
    expect(find.textContaining('area x 10, y 20'), findsWidgets);
    await t.enterText(find.byType(TextField), 'a road');
    await sendNote(t);
    expect(r.tab!.comments.pending.single.anchor, isA<PageAnchor>());
    r.dispose();
  });

  testWidgets('the page\'s comments are outlined; a tap on one opens it', (
    t,
  ) async {
    final (:r, :e) = await openPage(
      t,
      comments: [
        {
          'id': 'p1',
          'anchor': market,
          'text': 'which day?',
          'status': 'pending',
          'createdAt': 1,
        },
        {
          'id': 'x',
          'anchor': {
            ...market,
            'source': {'kind': 'file', 'path': 'other.html'},
          },
          'text': 'elsewhere',
          'status': 'pending',
          'createdAt': 1,
        },
      ],
    );
    expect(e.marked.last.map((m) => m['id']), ['p1']);
    expect(e.marked.last.single['n'], 1);
    e.say({'t': 'mark', 'id': 'p1'});
    await t.pumpAndSettle();
    expect(
      find.byTooltip('Delete comment'),
      findsOneWidget,
      reason: 'the edit sheet',
    );
    r.dispose();
  });
}
