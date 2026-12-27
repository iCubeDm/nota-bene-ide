import 'dart:ui' show SemanticsAction;

import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart'
    show CustomSemanticsAction, SemanticsNode;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/chat_header.dart';
import 'package:nb_app/chat/markdown.dart' show launchLink;
import 'package:nb_app/chat/feed.dart' show AssistantItem;
import 'package:nb_app/chat/message_menu.dart' show barLabels;
import 'package:nb_app/chat/paragraph.dart';
import 'package:nb_app/l10n/app_localizations.dart';
import 'package:nb_app/comments/chat_anchor.dart';
import 'package:nb_app/comments/strings.g.dart';
import 'package:nb_protocol/nb_protocol.dart';

import 'support/rig.dart';
import 'support/sheet.dart';

void main() {
  late Rig r;
  setUp(() => r = Rig());
  tearDown(() => r.dispose());

  const first =
      'Recording starts after a short hold. Slide left cancels, up locks, and a '
      'release sends it, as in the messengers people already know, with no extra step.';
  const second = 'The hold delay is one constant, so changing it is one line.';
  const third = 'Tests are green.';
  const reply = '$first\n\n$second\n\n$third';

  Future<void> open(
    WidgetTester t, {
    String text = reply,
    // the turn is over: no Stop floats over the end of the feed
    bool done = false,
  }) => r.open(
    t,
    events: [
      {'kind': 'user', 'id': 'u1', 'text': 'Hello there', 'ts': 1},
      agent({'t': 'message', 'id': 'a1', 'text': text}),
      if (done)
        agent({
          't': 'turn-end',
          'stop': 'done',
          'secs': 1,
          'answers': 'all',
          'queued': 0,
        }),
    ],
  );

  Future<void> tapPara(WidgetTester t, String start) async {
    // a paragraph that carries a comment is also a line of the Comments pane
    await t.tap(find.textContaining(start).first);
    await t.pumpAndSettle();
  }

  final bubble = find.byKey(const ValueKey('para-labels'));
  final bar = find.byKey(const ValueKey('para-bar'));
  final more = find.byKey(const ValueKey('para-more'));
  Finder barButton(String s) =>
      find.descendant(of: bar, matching: find.widgetWithText(InkWell, s));

  testWidgets('a tap on a paragraph targets it: bubble above, bar below, '
      'no scrim', (t) async {
    await open(t, done: true);
    expect(bubble, findsNothing);
    await tapPara(t, 'The hold');
    expect(bubble, findsOneWidget);
    expect(bar, findsOneWidget);
    expect(find.byKey(const ValueKey('menu-scrim')), findsNothing);
    final para = t.getRect(find.textContaining('The hold'));
    expect(t.getRect(bubble).bottom, lessThanOrEqualTo(para.top));
    expect(t.getRect(bar).top, greaterThanOrEqualTo(para.bottom));
    expect(t.getRect(bar).height, 48);
    // five quick labels and the chevron
    for (final l in barLabels) {
      expect(
        find.descendant(of: bubble, matching: find.text(l.emoji)),
        findsOneWidget,
      );
    }
    expect(
      find.descendant(
        of: bubble,
        matching: find.text(
          quickLabels.firstWhere((l) => !barLabels.contains(l)).emoji,
        ),
      ),
      findsNothing,
    );
    expect(more, findsOneWidget);
    expect(find.byKey(const ValueKey('para-target:a1:1')), findsOneWidget);
    expect(find.byKey(const ValueKey('para-target:a1:0')), findsNothing);
  });

  testWidgets('a second tap on it, or a tap outside, clears the target', (
    t,
  ) async {
    await open(t);
    await tapPara(t, 'The hold');
    await tapPara(t, 'The hold');
    expect(bubble, findsNothing);
    expect(find.byKey(const ValueKey('para-target:a1:1')), findsNothing);
    await tapPara(t, 'The hold');
    expect(bubble, findsOneWidget);
    await t.tap(find.text('Hello there'));
    await t.pumpAndSettle();
    expect(bubble, findsNothing);
    expect(bar, findsNothing);
  });

  testWidgets('while the agent works, Stop leaves no room below the last '
      'paragraph: the bar goes above it, under the bubble', (t) async {
    await open(t);
    await tapPara(t, 'Tests are green');
    final para = t.getRect(find.textContaining('Tests are green'));
    expect(t.getRect(bar).bottom, lessThanOrEqualTo(para.top));
    expect(t.getRect(bubble).bottom, lessThanOrEqualTo(t.getRect(bar).top));
  });

  testWidgets('a tap on another paragraph moves the target', (t) async {
    await open(t, done: true);
    await tapPara(t, 'The hold');
    // the first line of the paragraph above: the bubble covers only its end
    await t.tapAt(
      t.getTopLeft(find.textContaining('Recording')) + const Offset(20, 8),
    );
    await t.pumpAndSettle();
    expect(find.byKey(const ValueKey('para-target:a1:1')), findsNothing);
    expect(find.byKey(const ValueKey('para-target:a1:0')), findsOneWidget);
    expect(bubble, findsOneWidget);
  });

  /// What was announced to the accessibility channel, as the messages it carries.
  List<String> announcements(WidgetTester t) {
    final said = <String>[];
    t.binding.defaultBinaryMessenger.setMockDecodedMessageHandler<dynamic>(
      SystemChannels.accessibility,
      (m) async {
        if (m is Map && m['type'] == 'announce') {
          said.add((m['data'] as Map)['message'] as String);
        }
        return null;
      },
    );
    addTearDown(
      () => t.binding.defaultBinaryMessenger
          .setMockDecodedMessageHandler<dynamic>(
            SystemChannels.accessibility,
            null,
          ),
    );
    return said;
  }

  testWidgets('a label comments the paragraph, with no snackbar, and TalkBack '
      'hears it', (t) async {
    final said = announcements(t);
    await open(t);
    await tapPara(t, 'The hold');
    await t.tap(
      find.descendant(of: bubble, matching: find.text(quickLabels[2].emoji)),
    );
    await t.pumpAndSettle();
    final c = r.tab!.comments.all.single;
    final a = c.anchor as TextAnchor;
    final text = chatText(r.tab!.windowState.feed.items.last).text;
    expect((c.label, c.text), (QuickLabelId.clarify, ''));
    expect(a.quote, second);
    expect(a.start, text.indexOf(second));
    expect(a.end, text.indexOf(second) + second.length);
    expect((a.source as AnchorSourceMessage).id, 'a1');
    expect(bubble, findsNothing);
    expect(find.byType(SnackBar), findsNothing);
    expect(said, [
      '${quickLabels[2].emoji} ${quickLabels[2].text['en']} added',
    ]);
  });

  testWidgets('the same label again on the same paragraph removes it, and '
      'TalkBack hears that', (t) async {
    final said = announcements(t);
    await open(t);
    final emoji = quickLabels[2].emoji;
    Future<void> choose(String para, String e) async {
      await tapPara(t, para);
      await t.tap(find.descendant(of: bubble, matching: find.text(e)));
      await t.pumpAndSettle();
    }

    await choose('The hold', emoji);
    expect(r.tab!.comments.pending, hasLength(1));
    // another label, or another paragraph, adds its own
    await choose('The hold', quickLabels[1].emoji);
    await choose('Tests are', emoji);
    expect(r.tab!.comments.pending, hasLength(3));
    await choose('The hold', emoji);
    final left = r.tab!.comments.pending;
    expect(left, hasLength(2));
    expect(
      left.where((c) => (c.anchor as TextAnchor).quote == second).single.label,
      quickLabels[1].id,
    );
    expect(said.last, '$emoji ${quickLabels[2].text['en']} removed');
    expect(find.byType(SnackBar), findsNothing);
  });

  testWidgets('a label on a list item toggles per item', (t) async {
    await open(t, text: '- alpha one\n- beta two');
    final e = barLabels[0].emoji;
    for (final para in ['alpha one', 'beta two', 'alpha one']) {
      await tapPara(t, para);
      await t.tap(find.descendant(of: bubble, matching: find.text(e)));
      await t.pumpAndSettle();
    }
    expect(r.tab!.comments.pending.map((c) => (c.anchor as TextAnchor).quote), [
      'beta two',
    ]);
  });

  testWidgets('a typed comment with the same label is not taken away by the '
      'label', (t) async {
    await open(t);
    await tapPara(t, 'The hold');
    await t.tap(barButton('Comment'));
    await t.pumpAndSettle();
    await t.enterText(find.byType(TextField).last, 'why?');
    await tapSend(t);
    await t.pumpAndSettle();
    await tapPara(t, 'The hold');
    await t.tap(
      find.descendant(of: bubble, matching: find.text(barLabels[0].emoji)),
    );
    await t.pumpAndSettle();
    expect(r.tab!.comments.pending, hasLength(2));
  });

  testWidgets('the chevron grows the bubble into all eleven, named, and Less '
      'folds it', (t) async {
    await open(t);
    await tapPara(t, 'The hold');
    final before = t.getRect(bubble);
    await t.tap(more);
    await t.pumpAndSettle();
    expect(bubble, findsOneWidget);
    for (final l in quickLabels) {
      expect(
        find.descendant(of: bubble, matching: find.text(l.emoji)),
        findsOneWidget,
      );
      expect(
        find.descendant(of: bubble, matching: find.text(l.text['en']!)),
        findsOneWidget,
      );
    }
    expect(quickLabels, hasLength(11));
    expect(
      find.descendant(of: bubble, matching: find.text('Less')),
      findsOneWidget,
    );
    final after = t.getRect(bubble);
    expect(after.height, greaterThan(before.height));
    expect(after.bottom, before.bottom); // grows upward
    await t.tap(find.descendant(of: bubble, matching: find.text('Less')));
    await t.pumpAndSettle();
    expect(t.getRect(bubble).height, before.height);
    await t.tap(more);
    await t.pumpAndSettle();
    await t.tap(
      find.descendant(of: bubble, matching: find.text(quickLabels[9].emoji)),
    );
    await t.pumpAndSettle();
    expect((r.tab!.comments.all.single).label, quickLabels[9].id);
  });

  testWidgets('Comment opens the sheet with the paragraph as the quote', (
    t,
  ) async {
    await open(t);
    await tapPara(t, 'The hold');
    await t.tap(barButton('Comment'));
    await t.pumpAndSettle();
    expect(bubble, findsNothing);
    expect(find.text(second), findsWidgets);
    await t.enterText(find.byType(TextField).last, 'why one?');
    await tapSend(t);
    await t.pumpAndSettle();
    final c = r.tab!.comments.all.single;
    expect(c.text, 'why one?');
    expect((c.anchor as TextAnchor).quote, second);
  });

  testWidgets('Copy puts the paragraph text on the clipboard and says so', (
    t,
  ) async {
    String? copied;
    t.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method == 'Clipboard.setData') {
          copied = (call.arguments as Map)['text'] as String?;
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
    await open(t);
    await tapPara(t, 'The hold');
    await t.tap(barButton('Copy'));
    await t.pumpAndSettle();
    expect(copied, second);
    expect(find.text('Copied'), findsOneWidget);
    expect(bubble, findsNothing);
    expect(r.tab!.comments.all, isEmpty);
  });

  testWidgets('Pin is shown disabled', (t) async {
    await open(t);
    await tapPara(t, 'The hold');
    expect(t.widget<InkWell>(barButton('Pin')).onTap, isNull);
    await t.tap(barButton('Pin'), warnIfMissed: false);
    await t.pumpAndSettle();
    expect(bubble, findsOneWidget);
    expect(r.tab!.comments.all, isEmpty);
  });

  testWidgets('a link keeps its own tap; a code block and a user message '
      'are not targets', (t) async {
    final opened = <Uri>[];
    launchLink = (u) async {
      opened.add(u);
      return true;
    };
    addTearDown(() => launchLink = (u) async => false);
    await open(
      t,
      text:
          'See [the docs](https://example.com/d) now\n\n```\nfinal a = 42;\n```',
    );
    await t.tap(find.textContaining('the docs').first);
    await t.pumpAndSettle();
    expect(opened.single.host, 'example.com');
    expect(bubble, findsNothing);
    await t.tap(find.textContaining('final a').first);
    await t.pumpAndSettle();
    expect(bubble, findsNothing);
    await t.tap(find.text('Hello there'));
    await t.pumpAndSettle();
    expect(bubble, findsNothing);
  });

  testWidgets('a reply that still streams has no targets', (t) async {
    await r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'Hello there', 'ts': 1},
        agent({'t': 'message-start'}),
        agent({'t': 'message-chunk', 'text': 'Still typing this'}),
      ],
    );
    await t.tap(find.textContaining('Still typing'));
    await t.pumpAndSettle();
    expect(bubble, findsNothing);
  });

  testWidgets('long-press keeps the whole-message menu, with no Select text '
      'for a reply', (t) async {
    await open(t);
    await t.longPress(find.textContaining('The hold'));
    await t.pumpAndSettle();
    expect(find.text('Comment'), findsOneWidget);
    expect(find.text('Select text'), findsNothing);
    expect(bubble, findsNothing);
    await t.tapAt(const Offset(2, 2));
    await t.pumpAndSettle();
    await t.longPress(find.text('Hello there'));
    await t.pumpAndSettle();
    expect(find.text('Select text'), findsOneWidget);
  });

  /// The semantics nodes under [n], [n] first.
  Iterable<SemanticsNode> walk(SemanticsNode n) sync* {
    yield n;
    final kids = <SemanticsNode>[];
    n.visitChildren((k) {
      kids.add(k);
      return true;
    });
    for (final k in kids) {
      yield* walk(k);
    }
  }

  testWidgets('a paragraph is a button with a Comment action for TalkBack; '
      'its link stays a node of its own', (t) async {
    final h = t.ensureSemantics();
    await open(t, text: 'See [the docs](https://example.com/d) now\n\nSecond');
    final root =
        t.binding.renderViews.first.owner!.semanticsOwner!.rootSemanticsNode!;
    final nodes = walk(root).toList();
    final button = nodes.firstWhere(
      (n) =>
          n.getSemanticsData().flagsCollection.isButton &&
          (n.getSemanticsData().customSemanticsActionIds ?? []).isNotEmpty,
    );
    final data = button.getSemanticsData();
    expect(data.hasAction(SemanticsAction.tap), isTrue);
    final actions = data.customSemanticsActionIds!
        .map((i) => CustomSemanticsAction.getAction(i)?.label)
        .toSet();
    // Pin has no action until pins exist
    expect(actions, {'Comment'});
    final link = nodes.firstWhere(
      (n) => n.getSemanticsData().flagsCollection.isLink,
    );
    expect(link.getSemanticsData().hasAction(SemanticsAction.tap), isTrue);
    expect(identical(link, button), isFalse);
    h.dispose();
  });

  testWidgets('a paragraph right under the header: the popup stays below '
      'the header and on screen', (t) async {
    final many = List.generate(30, (i) => 'Paragraph number $i of many.');
    await open(t, text: many.join('\n\n'));
    // scroll to the oldest end: the first paragraph sits just under the header
    await t.dragFrom(const Offset(200, 300), const Offset(0, 5000));
    await t.pumpAndSettle();
    await t.tap(find.textContaining('Paragraph number 0 '));
    await t.pumpAndSettle();
    await t.tap(more);
    await t.pumpAndSettle();
    final screen = t.view.physicalSize / t.view.devicePixelRatio;
    final header = t.getRect(find.byType(ChatHeader));
    final b = t.getRect(bubble);
    expect(b.top, greaterThanOrEqualTo(header.bottom));
    expect(b.left, greaterThanOrEqualTo(0));
    expect(b.right, lessThanOrEqualTo(screen.width));
    expect(t.getRect(bar).bottom, lessThanOrEqualTo(screen.height));
  });

  testWidgets('a paragraph low in the feed: the bar is kept inside it and '
      'the grid grows upward', (t) async {
    await open(t);
    await tapPara(t, 'Tests are');
    final feed = t.getRect(find.byType(ListView).first);
    expect(t.getRect(bar).bottom, lessThanOrEqualTo(feed.bottom));
    await t.tap(more);
    await t.pumpAndSettle();
    expect(t.getRect(bubble).top, greaterThanOrEqualTo(feed.top));
    expect(
      t.getRect(bubble).bottom,
      lessThanOrEqualTo(t.getRect(find.textContaining('Tests are')).top),
    );
  });

  testWidgets('the comment on a paragraph is painted in the reply with its '
      'number', (t) async {
    await open(t);
    await tapPara(t, 'The hold');
    await t.tap(
      find.descendant(of: bubble, matching: find.text(quickLabels[1].emoji)),
    );
    await t.pumpAndSettle();
    final c = r.tab!.comments.all.single;
    expect(find.byKey(ValueKey('badge:${c.id}')), findsOneWidget);
  });

  testWidgets('a swipe to Files that starts on the target clears it and '
      'leaves no frames running', (t) async {
    await open(t);
    await tapPara(t, 'The hold');
    expect(bubble, findsOneWidget);
    await t.dragFrom(
      t.getCenter(find.textContaining('The hold')) + const Offset(100, 0),
      const Offset(300, 0),
    );
    await t.pumpAndSettle();
    expect(bubble, findsNothing);
    expect(bar, findsNothing);
    expect(t.binding.hasScheduledFrame, isFalse);
  });

  testWidgets('the Copy snackbar goes by itself and floats clear of the '
      'message field', (t) async {
    await open(t);
    await tapPara(t, 'The hold');
    await t.tap(barButton('Copy'));
    await t.pumpAndSettle(const Duration(milliseconds: 100));
    final snack = find.byType(SnackBar);
    expect(snack, findsOneWidget);
    final field = t.getRect(find.byType(TextField).first);
    final card = find
        .descendant(of: snack, matching: find.byType(Material))
        .first;
    expect(t.getRect(card).overlaps(field), isFalse);
    expect(t.getRect(card).bottom, lessThanOrEqualTo(field.top));
    await t.pump(const Duration(seconds: 5));
    await t.pumpAndSettle();
    expect(snack, findsNothing);
  });

  testWidgets('Android back clears the target and keeps the chat', (t) async {
    await open(t);
    await tapPara(t, 'The hold');
    await t.binding.handlePopRoute();
    await t.pumpAndSettle();
    expect(bubble, findsNothing);
    expect(find.byType(TextField), findsOneWidget);
    expect(find.byKey(const ValueKey('para-target:a1:1')), findsNothing);
  });

  testWidgets('a link in a labelled paragraph still opens', (t) async {
    final opened = <Uri>[];
    launchLink = (u) async {
      opened.add(u);
      return true;
    };
    addTearDown(() => launchLink = (u) async => false);
    await open(t, text: 'See [the docs](https://example.com/d) now\n\nOther');
    // the first word: the middle of the line is the link
    await t.tapAt(
      t.getTopLeft(find.textContaining('See').first) + const Offset(4, 8),
    );
    await t.pumpAndSettle();
    await t.tap(
      find.descendant(of: bubble, matching: find.text(barLabels[0].emoji)),
    );
    await t.pumpAndSettle();
    expect(r.tab!.comments.pending, hasLength(1));
    await t.tap(find.textContaining('the docs').first);
    await t.pumpAndSettle();
    expect(opened.single.host, 'example.com');
    expect(find.byType(BottomSheet), findsNothing);
  });

  testWidgets('two chats with the same reply ids hold no duplicate keys', (
    t,
  ) async {
    await open(t, text: '- alpha one\n- beta two');
    // the second chat, in the same tree, with the same ids
    final item = r.tab!.windowState.feed.items.last;
    final a = ParagraphTargets(r.tab!), b = ParagraphTargets(r.tab!);
    addTearDown(a.dispose);
    addTearDown(b.dispose);
    final assistant = item as AssistantItem;
    Widget block(ParagraphTargets x) => ParagraphHost(
      targets: x,
      child: Column(
        children: [
          ParagraphBlock(
            key: x.itemKey('a1', 1, 0),
            targets: x,
            item: assistant,
            block: 1,
            li: 0,
            child: const Text('item'),
          ),
        ],
      ),
    );
    final theme = Theme.of(t.element(find.byType(Scaffold).first));
    await t.pumpWidget(
      MaterialApp(
        theme: theme,
        localizationsDelegates: AppLocalizations.localizationsDelegates,
        supportedLocales: AppLocalizations.supportedLocales,
        home: Scaffold(body: Column(children: [block(a), block(b)])),
      ),
    );
    expect(t.takeException(), isNull);
  });

  group('list items are targets of their own', () {
    const list =
        'Intro line.\n\n- alpha one\n- beta two\n  - nested gamma\n- delta four';
    // pre-order: alpha 0, beta 1, nested gamma 2, delta 3 (the list is block 1)
    ValueKey<String> target(int li) => ValueKey('para-target:a1:1.$li');

    String? copied;
    void mockClipboard(WidgetTester t) {
      t.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'Clipboard.setData') {
            copied = (call.arguments as Map)['text'] as String?;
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
    }

    testWidgets('a tap on an item targets that item, not the whole list', (
      t,
    ) async {
      await open(t, text: list);
      await tapPara(t, 'alpha one');
      expect(bubble, findsOneWidget);
      expect(find.byKey(target(0)), findsOneWidget);
      expect(find.byKey(const ValueKey('para-target:a1:1')), findsNothing);
      final tint = t.getRect(find.byKey(target(0)));
      final item = t.getRect(find.textContaining('alpha one'));
      expect(tint.height, lessThan(item.height + 12));
      expect(t.getRect(bubble).bottom, lessThanOrEqualTo(item.top));
      expect(t.getRect(bar).top, greaterThanOrEqualTo(item.bottom));
      // another item moves the target
      await tapPara(t, 'delta four');
      expect(find.byKey(target(0)), findsNothing);
      expect(find.byKey(target(3)), findsOneWidget);
    });

    testWidgets('the highlight reaches left over the bullet', (t) async {
      await open(t, text: list);
      await tapPara(t, 'alpha one');
      expect(
        t.getRect(find.byKey(target(0))).left,
        lessThan(t.getRect(find.textContaining('alpha one')).left - 12),
      );
    });

    testWidgets('a tap on the bullet targets its item', (t) async {
      await open(t, text: list);
      final text = t.getRect(find.textContaining('delta four'));
      await t.tapAt(Offset(text.left - 14, text.center.dy));
      await t.pumpAndSettle();
      expect(find.byKey(target(3)), findsOneWidget);
    });

    testWidgets('a tap on a nested item\'s bullet targets the nested item', (
      t,
    ) async {
      await open(t, text: list);
      final text = t.getRect(find.textContaining('nested gamma'));
      await t.tapAt(Offset(text.left - 14, text.center.dy));
      await t.pumpAndSettle();
      expect(find.byKey(target(2)), findsOneWidget);
    });

    testWidgets('a bullet tap names its own item among nested ones', (t) async {
      await open(
        t,
        text: '- one\n  - one a\n  - one b\n- two\n  - two a\n- three',
      );
      // pre-order: one 0, one a 1, one b 2, two 3, two a 4, three 5
      for (final (text, li) in [
        ('one b', 2),
        ('two a', 4),
        ('three', 5),
        ('two', 3),
      ]) {
        final rect = t.getRect(find.text(text));
        await t.tapAt(Offset(rect.left - 14, rect.center.dy));
        await t.pumpAndSettle();
        expect(
          find.byKey(ValueKey('para-target:a1:0.$li')),
          findsOneWidget,
          reason: text,
        );
      }
    });

    testWidgets('a nested item is its own target, the parent covers its '
        'nested items', (t) async {
      mockClipboard(t);
      await open(t, text: list);
      await tapPara(t, 'nested gamma');
      expect(find.byKey(target(2)), findsOneWidget);
      expect(find.byKey(target(1)), findsNothing);
      await t.tap(barButton('Copy'));
      await t.pumpAndSettle();
      expect(copied, 'nested gamma');
      await tapPara(t, 'beta two');
      expect(find.byKey(target(1)), findsOneWidget);
      final parent = t.getRect(find.byKey(target(1)));
      expect(
        parent.bottom,
        greaterThanOrEqualTo(t.getRect(find.textContaining('nested')).bottom),
      );
      await t.tap(barButton('Copy'));
      await t.pumpAndSettle();
      expect(copied, 'beta two nested gamma');
    });

    testWidgets('a label and Comment anchor the item\'s own range', (t) async {
      await open(t, text: list);
      await tapPara(t, 'delta four');
      await t.tap(
        find.descendant(of: bubble, matching: find.text(quickLabels[2].emoji)),
      );
      await t.pumpAndSettle();
      final text = chatText(r.tab!.windowState.feed.items.last).text;
      var a = r.tab!.comments.all.single.anchor as TextAnchor;
      expect(a.quote, 'delta four');
      expect((a.start, a.end), (text.indexOf('delta four'), text.length));
      await tapPara(t, 'beta two');
      await t.tap(barButton('Comment'));
      await t.pumpAndSettle();
      await t.enterText(find.byType(TextField).last, 'why?');
      await tapSend(t);
      await t.pumpAndSettle();
      a = r.tab!.comments.all.last.anchor as TextAnchor;
      expect(a.quote, 'beta two nested gamma');
      expect(a.start, text.indexOf('beta two'));
      expect(a.end, text.indexOf('delta four') - 1);
    });

    testWidgets('an ordered list works the same', (t) async {
      mockClipboard(t);
      await open(t, text: 'Steps:\n\n1. first step\n2. second step');
      await tapPara(t, 'second step');
      expect(find.byKey(target(1)), findsOneWidget);
      await t.tap(barButton('Copy'));
      await t.pumpAndSettle();
      expect(copied, 'second step');
    });

    testWidgets('the comment on an item is painted at it with its number', (
      t,
    ) async {
      await open(t, text: list);
      await tapPara(t, 'alpha one');
      await t.tap(
        find.descendant(of: bubble, matching: find.text(quickLabels[1].emoji)),
      );
      await t.pumpAndSettle();
      final c = r.tab!.comments.all.single;
      expect(find.byKey(ValueKey('badge:${c.id}')), findsOneWidget);
    });

    testWidgets('a link in an item keeps its own tap', (t) async {
      final opened = <Uri>[];
      launchLink = (u) async {
        opened.add(u);
        return true;
      };
      addTearDown(() => launchLink = (u) async => false);
      await open(t, text: '- see [the docs](https://example.com/d)\n- other');
      await t.tap(find.textContaining('the docs').first);
      await t.pumpAndSettle();
      expect(opened.single.host, 'example.com');
      expect(bubble, findsNothing);
    });

    testWidgets('every item is a button with Comment for TalkBack', (t) async {
      final h = t.ensureSemantics();
      await open(t, text: list);
      final root =
          t.binding.renderViews.first.owner!.semanticsOwner!.rootSemanticsNode!;
      final buttons = walk(root)
          .where(
            (n) =>
                n.getSemanticsData().flagsCollection.isButton &&
                (n.getSemanticsData().customSemanticsActionIds ?? [])
                    .isNotEmpty,
          )
          .map((n) => n.getSemanticsData())
          .toList();
      // the intro, and four items (the nested one inside the second)
      expect(buttons, hasLength(5));
      for (final d in buttons) {
        expect(d.hasAction(SemanticsAction.tap), isTrue);
      }
      expect(
        buttons.where((d) => d.label.contains('nested gamma')),
        hasLength(1), // its own node: the parent's does not hold it
      );
      h.dispose();
    });

    testWidgets('a tap inside a list in a quote is not an item target', (
      t,
    ) async {
      await open(t, text: '> quoted text\n> - inner one');
      await tapPara(t, 'quoted text');
      expect(bubble, findsOneWidget);
      expect(find.byKey(const ValueKey('para-target:a1:0')), findsOneWidget);
    });
  });

  group('table cells', () {
    const table =
        'Intro line.\n\n| Step | Time |\n|---|---|\n| tunnel | 30 s |\n| depot | 40 s |';
    // document order: Step 0, Time 1, tunnel 2, 30 s 3, depot 4, 40 s 5 (the table is block 1)
    ValueKey<String> target(int cell) => ValueKey('para-target:a1:1.$cell');

    testWidgets('a tap on a cell targets that cell, not the whole table', (
      t,
    ) async {
      await open(t, text: table);
      await tapPara(t, '30 s');
      expect(bubble, findsOneWidget);
      expect(find.byKey(target(3)), findsOneWidget);
      expect(find.byKey(const ValueKey('para-target:a1:1')), findsNothing);
      final tint = t.getRect(find.byKey(target(3)));
      expect(tint.contains(t.getRect(find.text('30 s')).center), isTrue);
      expect(
        tint.contains(t.getRect(find.text('tunnel')).center),
        isFalse,
        reason: 'the next cell of the row is not in it',
      );
      // the bubble lies over the header
      await t.binding.handlePopRoute();
      await t.pumpAndSettle();
      await tapPara(t, 'Step');
      expect(find.byKey(target(0)), findsOneWidget, reason: 'a header cell');
    });

    testWidgets('a label and Comment anchor the cell\'s own text', (t) async {
      await open(t, text: table);
      await tapPara(t, 'depot');
      await t.tap(
        find.descendant(of: bubble, matching: find.text(quickLabels[2].emoji)),
      );
      await t.pumpAndSettle();
      final text = chatText(r.tab!.windowState.feed.items.last).text;
      final a = r.tab!.comments.all.single.anchor as TextAnchor;
      expect(a.quote, 'depot');
      expect(a.start, text.indexOf('depot'));
      expect(
        find.byKey(ValueKey('badge:${r.tab!.comments.all.single.id}')),
        findsOneWidget,
        reason: 'painted at the cell',
      );
    });
  });
}
