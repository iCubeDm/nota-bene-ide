import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/markdown.dart' show launchLink;
import 'package:nb_app/comments/chat_anchor.dart';
import 'package:nb_app/comments/strings.g.dart';
import 'package:nb_protocol/nb_protocol.dart';

import 'support/rig.dart';
import 'support/sheet.dart';

void main() {
  late Rig r;
  setUp(() => r = Rig());
  tearDown(() => r.dispose());

  const reply = '# Plan\n\nFirst **bold** line\nsecond line';

  Future<void> openChat(WidgetTester t) => r.open(
    t,
    events: [
      {'kind': 'user', 'id': 'u1', 'text': 'Hello there\nsecond', 'ts': 1},
      agent({'t': 'message', 'id': 'a1', 'text': reply}),
    ],
  );

  Future<void> hold(WidgetTester t, Finder f) async {
    await t.longPress(f);
    await t.pumpAndSettle();
  }

  Finder menuEntry(String s) => find.text(s);

  testWidgets(
    'long-press on a reply: five labels, the more button and the menu',
    (t) async {
      await openChat(t);
      await hold(t, find.textContaining('First'));
      final five = [
        for (final l in quickLabels)
          if ({
            QuickLabelId.looksGood,
            QuickLabelId.fire,
            QuickLabelId.clarify,
            QuickLabelId.verify,
            QuickLabelId.outOfScope,
          }.contains(l.id))
            l,
      ];
      expect(
        [for (final l in five) l.id.name],
        ['looksGood', 'fire', 'clarify', 'verify', 'outOfScope'],
      );
      final bar = find.byKey(const ValueKey('labels'));
      for (final l in five) {
        expect(
          find.descendant(of: bar, matching: find.text(l.emoji)),
          findsOneWidget,
        );
      }
      expect(
        find.descendant(
          of: bar,
          matching: find.text(
            quickLabels.firstWhere((l) => l.id == QuickLabelId.example).emoji,
          ),
        ),
        findsNothing,
      );
      for (final s in ['Comment', 'Copy', 'Reply']) {
        expect(menuEntry(s), findsOneWidget);
      }
      // a reply is commented by paragraph: no selecting inside it
      expect(menuEntry('Select text'), findsNothing);
      await t.tap(find.byKey(const ValueKey('labels-more')));
      await t.pumpAndSettle();
      for (final l in quickLabels) {
        expect(
          find.descendant(of: bar, matching: find.text(l.emoji)),
          findsOneWidget,
        );
      }
    },
  );

  testWidgets('the message stays in its place, lit; the actions come in a '
      'sheet at the bottom', (t) async {
    // replies under it lift it above the sheet
    await r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'Hello there\nsecond', 'ts': 1},
        for (var i = 0; i < 8; i++)
          agent({'t': 'message', 'id': 'a$i', 'text': 'Reply number $i'}),
      ],
    );
    final before = t.getRect(find.textContaining('Hello'));
    await hold(t, find.textContaining('Hello'));
    // no copy of it over the scrim
    expect(find.textContaining('Hello'), findsOneWidget);
    expect(t.getRect(find.textContaining('Hello')), before);
    final sheet = find.byKey(const ValueKey('menu-sheet'));
    expect(
      t.getRect(sheet).bottom,
      t.view.physicalSize.height / t.view.devicePixelRatio,
    );
    expect(t.getRect(sheet).top, greaterThan(before.bottom));
    expect(
      find.descendant(
        of: sheet,
        matching: find.byKey(const ValueKey('labels')),
      ),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('menu-preview')), findsNothing);
  });

  testWidgets('a message the sheet hides: the sheet starts with its first '
      'lines', (t) async {
    await openChat(t);
    await hold(t, find.textContaining('First'));
    final sheet = t.getRect(find.byKey(const ValueKey('menu-sheet')));
    final reply = t.getRect(find.textContaining('First').first);
    expect(reply.top, greaterThan(sheet.top - 48));
    final preview = find.byKey(const ValueKey('menu-preview'));
    expect(
      find.descendant(of: preview, matching: find.textContaining('First')),
      findsOneWidget,
    );
  });

  testWidgets('an emoji comments the whole message with that label', (t) async {
    await openChat(t);
    await hold(t, find.textContaining('First'));
    await t.tap(find.text(quickLabels[1].emoji));
    await t.pumpAndSettle();
    final c = r.tab!.comments.all.single;
    final a = c.anchor as TextAnchor;
    final text = chatText(r.tab!.windowState.feed.items.last).text;
    expect((c.label, c.text), (QuickLabelId.fire, ''));
    expect((a.start, a.end, a.quote), (0, text.length, text));
    expect((a.source as AnchorSourceMessage).id, 'a1');
    expect(find.byKey(const ValueKey('labels')), findsNothing);
  });

  testWidgets('Comment opens the sheet with the message and saves', (t) async {
    await openChat(t);
    await hold(t, find.textContaining('Hello'));
    await t.tap(menuEntry('Comment'));
    await t.pumpAndSettle();
    expect(find.byKey(const ValueKey('labels')), findsNothing);
    expect(find.textContaining('Hello there'), findsWidgets);
    await t.enterText(find.byType(TextField).last, 'why this?');
    await sendNote(t);
    await t.pumpAndSettle();
    final c = r.tab!.comments.all.single;
    final a = c.anchor as TextAnchor;
    final text = chatText(r.tab!.windowState.feed.items.first).text;
    expect(c.text, 'why this?');
    expect((a.start, a.end), (0, text.length));
    expect((a.source as AnchorSourceMessage).id, 'u1');
  });

  testWidgets('the sheet quotes a long message cut, the anchor keeps it', (
    t,
  ) async {
    final long = List.filled(60, 'word').join(' ');
    await r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': long, 'ts': 1},
      ],
    );
    await hold(t, find.textContaining('word word'));
    await t.tap(menuEntry('Comment'));
    await t.pumpAndSettle();
    expect(find.text('${long.substring(0, 200)}…'), findsOneWidget);
    await sendNote(t);
    await t.pumpAndSettle();
    expect((r.tab!.comments.all.single.anchor as TextAnchor).quote, long);
  });

  testWidgets('Copy puts the Markdown source on the clipboard', (t) async {
    String? copied;
    t.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method == 'Clipboard.setData') {
          copied = (call.arguments as Map)['text'] as String;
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
    await openChat(t);
    await hold(t, find.textContaining('First'));
    await t.tap(menuEntry('Copy'));
    await t.pumpAndSettle();
    expect(copied, reply);
    expect(find.byKey(const ValueKey('labels')), findsNothing);
  });

  testWidgets('Reply quotes every line into the draft and focuses it', (
    t,
  ) async {
    await openChat(t);
    await hold(t, find.textContaining('First'));
    await t.tap(menuEntry('Reply'));
    await t.pumpAndSettle();
    final field = t.widget<TextField>(find.byType(TextField));
    expect(
      field.controller!.text,
      '> # Plan\n> \n> First **bold** line\n> second line\n\n',
    );
    expect(field.focusNode!.hasFocus, isTrue);
  });

  testWidgets('Reply goes after a draft already typed', (t) async {
    await openChat(t);
    await t.enter('mine');
    await hold(t, find.textContaining('Hello'));
    await t.tap(menuEntry('Reply'));
    await t.pumpAndSettle();
    expect(
      t.widget<TextField>(find.byType(TextField)).controller!.text,
      'mine\n> Hello there\n> second\n\n',
    );
  });

  testWidgets('a streaming reply and a tool line open nothing', (t) async {
    await r.open(
      t,
      events: [
        agent({
          't': 'tool-call',
          'id': 't1',
          'name': 'Bash',
          'input': {'command': 'ls'},
          'sub': false,
        }),
        agent({'t': 'message-start'}),
        agent({'t': 'message-chunk', 'text': 'Still typing'}),
      ],
    );
    await hold(t, find.textContaining('Still typing'));
    expect(menuEntry('Comment'), findsNothing);
    await hold(t, find.text('Bash'));
    expect(menuEntry('Comment'), findsNothing);
  });

  testWidgets('a tap on the scrim closes the menu', (t) async {
    await openChat(t);
    await hold(t, find.textContaining('First'));
    await t.tapAt(const Offset(5, 300));
    await t.pumpAndSettle();
    expect(menuEntry('Comment'), findsNothing);
  });

  testWidgets('the sheet leaves the way it came: down', (t) async {
    await openChat(t);
    await hold(t, find.textContaining('First'));
    final sheet = find.byKey(const ValueKey('menu-sheet'));
    final open = t.getRect(sheet).top;
    await t.tapAt(const Offset(5, 5));
    await t.pump();
    await t.pump(const Duration(milliseconds: 50));
    expect(sheet, findsOneWidget);
    expect(t.getRect(sheet).top, greaterThan(open));
    await t.pumpAndSettle();
    expect(sheet, findsNothing);
  });

  testWidgets('a pull down closes the menu; a short slow one springs back', (
    t,
  ) async {
    await openChat(t);
    await hold(t, find.textContaining('First'));
    final sheet = find.byKey(const ValueKey('menu-sheet'));
    final open = t.getRect(sheet).top;
    final g = await t.startGesture(t.getTopLeft(sheet) + const Offset(200, 4));
    for (var i = 0; i < 4; i++) {
      await g.moveBy(const Offset(0, 5));
      await t.pump(const Duration(milliseconds: 100));
    }
    expect(t.getRect(sheet).top, greaterThan(open + 10));
    await g.up();
    await t.pumpAndSettle();
    expect(t.getRect(sheet).top, closeTo(open, .01));
    await t.flingFrom(
      t.getTopLeft(sheet) + const Offset(200, 4),
      const Offset(0, 120),
      1000,
    );
    await t.pumpAndSettle();
    expect(sheet, findsNothing);
    expect(menuEntry('Comment'), findsNothing);
  });

  testWidgets('back closes the menu and not the chat', (t) async {
    await openChat(t);
    await hold(t, find.textContaining('First'));
    await t.binding.handlePopRoute();
    await t.pumpAndSettle();
    expect(menuEntry('Comment'), findsNothing);
    expect(find.byType(TextField), findsOneWidget);
  });

  testWidgets('the user bubble shows Markdown with breaks and HTML as text', (
    t,
  ) async {
    await r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'a **b**\nc <i>d</i>', 'ts': 1},
      ],
    );
    final rich = t.widget<RichText>(
      find.descendant(
        of: find.byKey(const ValueKey('bubble')),
        matching: find.byType(RichText),
      ),
    );
    final plain = rich.text.toPlainText();
    expect(plain, 'a b\nc <i>d</i>');
  });

  group('long press on what the reply holds', () {
    const body =
        'Intro text\n\n```dart\nfinal answer = 42;\n```\n\nSee [the docs](https://example.com/d) now';
    Future<void> open(WidgetTester t) => r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'Hello', 'ts': 1},
        agent({'t': 'message', 'id': 'a1', 'text': body}),
      ],
    );

    testWidgets('a code block opens the message menu', (t) async {
      await open(t);
      await t.longPressAt(t.getCenter(find.textContaining('answer').first));
      await t.pumpAndSettle();
      expect(menuEntry('Reply'), findsOneWidget);
      expect(menuEntry('Comment'), findsOneWidget);
    });

    testWidgets('a link opens the menu and does not open the link; a tap '
        'on it opens the link and no menu', (t) async {
      final opened = <Uri>[];
      launchLink = (u) async {
        opened.add(u);
        return true;
      };
      addTearDown(() => launchLink = (u) async => false);
      await open(t);
      await t.longPressAt(t.getCenter(find.textContaining('the docs').first));
      await t.pumpAndSettle();
      expect(menuEntry('Reply'), findsOneWidget);
      expect(opened, isEmpty);
      await t.tapAt(const Offset(2, 2)); // the scrim
      await t.pumpAndSettle();
      expect(menuEntry('Reply'), findsNothing);
      await t.tapOnText(find.textRange.ofSubstring('the docs').first);
      await t.pumpAndSettle();
      expect(opened, [Uri.parse('https://example.com/d')]);
      expect(menuEntry('Reply'), findsNothing);
    });
  });

  group('the menu lives as long as its route is the current one', () {
    testWidgets('a route pushed over the chat closes it', (t) async {
      await openChat(t);
      await hold(t, find.textContaining('First'));
      expect(menuEntry('Reply'), findsOneWidget);
      final nav = Navigator.of(t.element(find.byType(Scaffold).first));
      nav.push(MaterialPageRoute<void>(builder: (_) => const Text('covering')));
      await t.pumpAndSettle();
      expect(find.text('covering'), findsOneWidget);
      expect(menuEntry('Reply'), findsNothing);
      expect(find.byKey(const ValueKey('menu-scrim')), findsNothing);
      nav.pop();
      await t.pumpAndSettle();
      expect(find.byKey(const ValueKey('menu-scrim')), findsNothing);
    });

    testWidgets('a bottom sheet over the chat closes it', (t) async {
      await openChat(t);
      await hold(t, find.textContaining('First'));
      showModalBottomSheet<void>(
        context: t.element(find.byType(Scaffold).first),
        builder: (_) => const SizedBox(height: 100, child: Text('sheet')),
      );
      await t.pumpAndSettle();
      expect(find.text('sheet'), findsOneWidget);
      expect(find.byKey(const ValueKey('menu-scrim')), findsNothing);
    });
  });
}
