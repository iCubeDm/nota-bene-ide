import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/chat_header.dart';
import 'package:nb_app/chat/composer.dart';
import 'package:nb_app/ui/folder_tabs.dart';

import 'support/rig.dart';

// A phone on its side (#747): the chrome gives its height to the feed. A portrait phone keeps its layout.
void main() {
  const side = Size(830, 380), upright = Size(384, 830);
  late Rig r;
  late List<MethodCall> chrome;
  setUp(() => r = Rig());
  tearDown(() => r.dispose());

  final history = [
    for (var i = 0; i < 30; i++) ...[
      {
        'kind': 'user',
        'id': 'u$i',
        'text': 'message number $i',
        'ts': 1,
        'historic': true,
      },
      agent({'t': 'message', 'id': 'a$i', 'text': 'reply number $i'}),
    ],
  ];

  Future<void> open(
    WidgetTester t,
    Size size, {
    List<Map<String, Object?>>? events,
  }) async {
    t.view.physicalSize = size;
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.reset);
    chrome = [];
    t.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method.startsWith('SystemChrome.setEnabledSystemUI')) {
          chrome.add(call);
        }
        return null;
      },
    );
    addTearDown(
      () => t.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      ),
    );
    await r.open(t, events: events ?? history);
  }

  Finder header() => find.byType(ChatHeader).hitTestable();
  Finder line() => find.byKey(const ValueKey('state-line')).hitTestable();

  Future<void> scroll(WidgetTester t, double dy) async {
    await t.drag(find.byKey(const ValueKey('feed')), Offset(0, dy));
    await t.pumpAndSettle();
  }

  int lines(WidgetTester t) => t
      .widget<TextField>(
        find.descendant(
          of: find.byType(Composer),
          matching: find.byType(TextField),
        ),
      )
      .maxLines!;

  testWidgets('the tabs join the header in one row, right of the title', (
    t,
  ) async {
    await open(t, side);
    final head = t.getRect(find.byType(ChatHeader));
    final tabs = t.getRect(find.byType(FolderTabs));
    expect(tabs.top, greaterThanOrEqualTo(head.top));
    expect(tabs.bottom, lessThanOrEqualTo(head.bottom));
    expect(tabs.left, greaterThanOrEqualTo(head.right));
    expect(tabs.right, side.width - 8);
  });

  testWidgets(
    'the header slides away toward older messages and back toward the newest',
    (t) async {
      await open(t, side);
      expect(header(), findsOneWidget);
      await scroll(t, 150);
      expect(header(), findsNothing);
      expect(find.byType(FolderTabs).hitTestable(), findsNothing);
      // the top of the screen is the feed's now
      expect(
        find.byKey(const ValueKey('band-solid-top')).hitTestable(),
        findsNothing,
      );
      await scroll(t, -60);
      expect(header(), findsOneWidget);
    },
  );

  testWidgets('while the agent works its state line stays', (t) async {
    // the last message is the user's, unanswered: the agent works on it
    await open(
      t,
      side,
      events: [
        ...history,
        {'kind': 'user', 'id': 'go', 'text': 'go on', 'ts': 1},
      ],
    );
    await scroll(t, 150);
    expect(header(), findsNothing);
    expect(line(), findsOneWidget);
    expect(t.getRect(line()).top, lessThan(12));
  });

  testWidgets('idle, nothing stays of the hidden header', (t) async {
    await open(t, side);
    await scroll(t, 150);
    expect(line(), findsNothing);
  });

  testWidgets('with the keyboard open the header is hidden entirely', (
    t,
  ) async {
    await open(
      t,
      side,
      events: [
        ...history,
        {'kind': 'user', 'id': 'go', 'text': 'go on', 'ts': 1},
      ],
    );
    t.view.viewInsets = const FakeViewPadding(bottom: 200);
    await t.pumpAndSettle();
    expect(header(), findsNothing);
    expect(line(), findsNothing);
    t.view.resetViewInsets();
    await t.pumpAndSettle();
    expect(header(), findsOneWidget);
  });

  testWidgets(
    'the status bar is hidden, and shown again upright and on leaving',
    (t) async {
      await open(t, side);
      expect(chrome.single.method, 'SystemChrome.setEnabledSystemUIOverlays');
      expect(chrome.single.arguments, ['SystemUiOverlay.bottom']);
      t.view.physicalSize = upright;
      await t.pumpAndSettle();
      expect(chrome.last.arguments, [
        'SystemUiOverlay.top',
        'SystemUiOverlay.bottom',
      ]);
      t.view.physicalSize = side;
      await t.pumpAndSettle();
      expect(chrome.last.arguments, ['SystemUiOverlay.bottom']);
      final n = chrome.length;
      await t.pumpWidget(const SizedBox());
      expect(chrome.length, n + 1);
      expect(chrome.last.arguments, [
        'SystemUiOverlay.top',
        'SystemUiOverlay.bottom',
      ]);
    },
  );

  testWidgets('the message field grows to 3 lines', (t) async {
    await open(t, side);
    expect(lines(t), 3);
  });

  testWidgets('a wide short screen hides the status bar and keeps 3 lines', (
    t,
  ) async {
    await open(t, const Size(900, 400));
    expect(chrome.single.arguments, ['SystemUiOverlay.bottom']);
    expect(lines(t), 3);
  });

  testWidgets('upright nothing changes', (t) async {
    await open(t, upright);
    // the tabs under the header, a strip of their own
    expect(
      t.getRect(find.byType(FolderTabs)).top,
      greaterThanOrEqualTo(t.getRect(find.byType(ChatHeader)).bottom),
    );
    await scroll(t, 150);
    expect(header(), findsOneWidget);
    expect(lines(t), 6);
    expect(chrome, isEmpty);
  });

  testWidgets('a portrait screen under 500 dp high is not short', (t) async {
    // a small phone at a large interface size
    await open(t, const Size(277, 492));
    expect(lines(t), 6);
    expect(chrome, isEmpty);
  });
}
