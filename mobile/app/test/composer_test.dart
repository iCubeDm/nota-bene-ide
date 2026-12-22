import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:nb_app/chat/markdown_text.dart';
import 'package:nb_app/theme.dart';
import 'package:nb_app/store/vault.dart';
import 'package:nb_app/store/voice_lang.dart';
import 'package:nb_app/voice/record_button.dart';
import 'package:nb_app/voice/record_row.dart';
import 'package:nb_app/voice/player.dart';
import 'package:nb_channel/nb_channel.dart';

import 'support/rig.dart';
import 'support/voice_fakes.dart';

void main() {
  late Rig r;
  setUp(() => r = Rig());
  tearDown(() => r.dispose());

  testWidgets('send writes a send message and clears the field', (t) async {
    await r.open(t);
    await t.enter('Next step please');
    await t.tap(find.byTooltip('Send'));
    await t.pumpAndSettle();
    final m = r.sent.single;
    expect((m['type'], m['text']), ('send', 'Next step please'));
    expect(m['id'], matches(RegExp(r'^[0-9a-f-]{36}$')));
    expect(m.containsKey('force'), isFalse);
    expect(find.text('Next step please'), findsNothing);
  });

  testWidgets('the field draws markdown and continues a list (issue 726)', (
    t,
  ) async {
    await r.open(t);
    await t.enter('- a');
    await t.enter('- a\n');
    final field = t.widget<TextField>(find.byType(TextField));
    expect(field.controller, isA<MarkdownText>());
    expect(field.controller!.text, '- a\n- ');
    expect((field.controller! as MarkdownText).shell, isTrue);
  });

  testWidgets('the field hides a mark the caret is away from (issue 726)', (
    t,
  ) async {
    await r.open(t);
    await t.enter('**a** b');
    final span = t
        .state<EditableTextState>(find.byType(EditableText))
        .buildTextSpan();
    final mark = span.children!.first as TextSpan;
    expect(mark.text, '**');
    expect(mark.style!.fontSize, 0);
  });

  group('the shared draft (issue 174)', () {
    testWidgets('a send writes the emptied draft at once', (t) async {
      await r.open(t);
      await t.enter('hello');
      await t.tap(find.byTooltip('Send'));
      await t.pumpAndSettle();
      expect(r.sent.single['text'], 'hello');
      expect(r.drafts.first['text'], 'hello');
      expect(r.drafts.last['text'], '');
      final all = [for (final m in r.ch.sentOn(r.ch.lastWsId)) m['type']];
      expect(all.lastIndexOf('draft'), greaterThan(all.indexOf('send')));
    });

    testWidgets('leaving the chat writes what was typed last', (t) async {
      await r.open(t);
      await t.enter('a');
      await t.enter('ab');
      await t.pumpWidget(const SizedBox());
      expect(r.drafts.last['text'], 'ab');
    });

    testWidgets('another client\'s draft shows, its image read from /attach', (
      t,
    ) async {
      final png = base64Decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      );
      await r.open(t);
      r.ch.onHttp = (port, method, path) async =>
          (status: 200, headers: const <String, String>{}, body: png);
      final id = 'c' * 64;
      r.event({
        'kind': 'draft',
        'sessionId': null,
        'text': 'from the computer',
        'images': [
          {'id': id, 'mediaType': 'image/png'},
        ],
        'ack': 'theirs',
      });
      await t.pumpAndSettle();
      expect(find.text('from the computer'), findsOneWidget);
      expect(find.byKey(const ValueKey('thumb')), findsOneWidget);
      expect(r.ch.requests, contains('GET /attach/$id'));
      expect(r.drafts, isEmpty, reason: 'a foreign draft is no local edit');
    });

    testWidgets(
      'a ! draft is not sent: the phone runs no shell command; ![ is an image link',
      (t) async {
        await r.open(t);
        await t.enter('! ls -la');
        await t.tap(find.byTooltip('Send'));
        await t.pumpAndSettle();
        expect(r.sent, isEmpty);
        expect(find.text('! ls -la'), findsOneWidget);
        expect(textIn('only on the computer'), findsOneWidget);
        await t.pump(const Duration(seconds: 5)); // the note goes
        await t.pumpAndSettle();
        await t.enter('![a](b.png)');
        await t.tap(find.byTooltip('Send'));
        await t.pumpAndSettle();
        expect(r.sent.single['text'], '![a](b.png)');
      },
    );
  });

  testWidgets('send while busy asks and sends force', (t) async {
    await r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
      ],
    );
    await t.enter('Change of plan');
    await t.tap(find.byTooltip('Send'));
    await t.pumpAndSettle();
    expect(textIn('interrupt'), findsWidgets);
    await t.tapText('Send now');
    expect(r.sent.single['force'], isTrue);
  });

  testWidgets('while busy a message can wait for its turn instead', (t) async {
    await r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
      ],
    );
    await t.enter('After that, this');
    await t.tap(find.byTooltip('Send'));
    await t.pumpAndSettle();
    await t.tapText('Send after this turn');
    final m = r.sent.single;
    expect((m['text'], m.containsKey('force')), ('After that, this', false));
  });

  testWidgets('a send that cannot go keeps the text', (t) async {
    await r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
      ],
    );
    await t.enter('Keep me');
    await t.tap(find.byTooltip('Send'));
    await t.pumpAndSettle();
    r.ch.host(
      Close(r.ch.lastWsId, 1006),
    ); // the window went while the dialog was up
    await t.pumpAndSettle();
    await t.tapText('Send now');
    expect(r.sent, isEmpty);
    expect(find.text('Keep me'), findsOneWidget);
  });

  testWidgets('send-refused keeps the text', (t) async {
    await r.open(t);
    await t.enter('Hello');
    await t.tap(find.byTooltip('Send'));
    await t.pumpAndSettle();
    r.event({
      'kind': 'send-refused',
      'id': r.sent.single['id'],
      'reason': 'switching',
    });
    await t.pumpAndSettle();
    expect(find.text('Hello'), findsOneWidget);
    expect(find.byType(SnackBar), findsOneWidget);
  });

  testWidgets('stop is offered while busy and sends interrupt', (t) async {
    await r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
      ],
    );
    await t.tap(find.byTooltip('Stop'));
    await t.pumpAndSettle();
    expect(r.sent.single, {'type': 'interrupt'});
  });

  testWidgets(
    'offline keeps the draft and greys Send; the hint stays Message',
    (t) async {
      await r.open(t);
      r.ch.drop();
      await t.pumpAndSettle();
      final field = t.widget<TextField>(find.byType(TextField));
      expect(field.enabled, isNot(false));
      expect(field.decoration!.hintText, 'Message');
      await t.enter('still writing');
      expect(find.text('still writing'), findsOneWidget);
      expect(
        t.widget<IconButton>(find.byKey(const ValueKey('send'))).onPressed,
        isNull,
      );
    },
  );

  testWidgets('Send is there once there is something to send, the mic '
      'before', (t) async {
    await r.open(t);
    expect(find.byKey(const ValueKey('send')), findsNothing);
    expect(find.byKey(const ValueKey('mic')), findsOneWidget);
    await t.enter('x');
    final send = find.byKey(const ValueKey('send'));
    expect(t.widget<IconButton>(send).onPressed, isNotNull);
  });

  testWidgets(
    'busy: Stop sits beside the mic, which is Send once there is something to send',
    (t) async {
      await r.open(
        t,
        events: [
          {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
        ],
      );
      expect(find.byTooltip('Stop'), findsOneWidget);
      final send = find.byKey(const ValueKey('send'));
      expect(send, findsNothing);
      await t.enter('more');
      expect(find.byTooltip('Stop'), findsOneWidget);
      expect(t.widget<IconButton>(send).onPressed, isNotNull);
      await t.tap(find.byKey(const ValueKey('send')));
      await t.pumpAndSettle();
      expect(textIn('interrupt'), findsWidgets);
    },
  );

  testWidgets('the feed ends above the composer, also with the keyboard up', (
    t,
  ) async {
    await r.open(
      t,
      events: [
        {'kind': 'user', 'id': 'u1', 'text': 'newest words', 'ts': 1},
      ],
    );
    double gap() =>
        t.getTopLeft(find.byKey(const ValueKey('composer'))).dy -
        t.getBottomLeft(find.text('newest words')).dy;
    expect(gap(), greaterThanOrEqualTo(0));
    t.view.viewInsets = const FakeViewPadding(bottom: 300);
    addTearDown(t.view.resetViewInsets);
    await t.pumpAndSettle();
    expect(gap(), greaterThanOrEqualTo(0));
  });

  group('voice', () {
    late RecorderMock rec;
    setUp(() {
      rec = RecorderMock()..install();
      VoicePlayer.shared = VoicePlayer(files: MemoryVoiceFiles());
    });
    tearDown(() => rec.uninstall());

    final working = [
      {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
    ];

    final voice = {'id': 'e' * 64, 'ms': 2000, 'wave': List.filled(48, 5)};
    HttpAnswer ok() => (
      status: 200,
      headers: const <String, String>{},
      body: Uint8List.fromList(utf8.encode(jsonEncode(voice))),
    );
    HttpAnswer refuse(int status) =>
        (status: status, headers: const <String, String>{}, body: Uint8List(0));

    Future<void> openVoice(
      WidgetTester t, {
      int protocol = 41,
      String? dictation = 'whisper',
      List<Map<String, Object?>> events = const [],
    }) => r.open(
      t,
      events: events,
      hello: {
        'kind': 'hello',
        'protocol': protocol,
        'capabilities': Rig.caps(dictation: dictation),
      },
    );

    Future<void> record(WidgetTester t) async {
      final g = await t.startGesture(t.getCenter(find.byType(RecordButton)));
      await t.pump(const Duration(milliseconds: 700));
      await g.up();
      await t.pump();
      await t.pump();
    }

    testWidgets(
      'the mic is the round button while there is nothing to send; typing makes it Send',
      (t) async {
        await openVoice(t);
        expect(find.byType(RecordButton), findsOneWidget);
        expect(find.byKey(const ValueKey('send')), findsNothing);
        expect(t.getSize(find.byType(RecordButton)), const Size(40, 40));
        await t.enter('x');
        await t.pumpAndSettle();
        expect(find.byType(RecordButton), findsNothing);
        expect(
          t.getSize(find.byKey(const ValueKey('send'))),
          const Size(40, 40),
        );
        await t.enter('');
        await t.pumpAndSettle();
        expect(find.byType(RecordButton), findsOneWidget);
      },
    );

    testWidgets('without Whisper the mic opens its sheet', (t) async {
      await openVoice(t, dictation: null);
      await t.tap(find.byType(RecordButton));
      await t.pumpAndSettle();
      expect(find.text('Dictation by Whisper'), findsOneWidget);
    });

    testWidgets(
      'without Whisper the mic opens the sheet also while the agent works and for TalkBack',
      (t) async {
        final h = t.ensureSemantics();
        await openVoice(t, dictation: null, events: working);
        await t.tap(find.byType(RecordButton));
        await t.pumpAndSettle();
        expect(find.text('Dictation by Whisper'), findsOneWidget);
        expect(find.byType(SnackBar), findsNothing);
        await t.tapAt(const Offset(5, 5));
        await t.pumpAndSettle();
        expect(find.text('Dictation by Whisper'), findsNothing);
        t.semantics.tap(find.semantics.byLabel('Hold to record'));
        await t.pumpAndSettle();
        expect(find.text('Dictation by Whisper'), findsOneWidget);
        expect(rec.calls, isEmpty);
        h.dispose();
      },
    );

    testWidgets(
      'attach and mic are inside the field; typing floats attach out of the row and the mic becomes Send inside it',
      (t) async {
        await openVoice(t);
        final field = find.byType(TextField);
        final box = find.ancestor(of: field, matching: find.byType(Container));
        final inside = t.getRect(box.first);
        final clip = find.byKey(const ValueKey('attach'));
        final mic = find.byType(RecordButton);
        expect(inside.contains(t.getCenter(clip)), isTrue);
        expect(inside.contains(t.getCenter(mic)), isTrue);
        await t.enter('word ' * 80);
        await t.pumpAndSettle();
        expect(clip, findsNothing);
        expect(find.byKey(const ValueKey('attach-floating')), findsOneWidget);
        expect(mic, findsNothing);
        final send = find.byKey(const ValueKey('send'));
        expect(t.getRect(box.first).contains(t.getCenter(send)), isTrue);
        await t.enter('');
        await t.pumpAndSettle();
        expect(clip, findsOneWidget);
        expect(mic, findsOneWidget);
      },
    );

    testWidgets('Stop floats 12 above Send and takes no room from the feed', (
      t,
    ) async {
      await openVoice(t);
      final before = t.getSize(find.byKey(const ValueKey('composer')));
      expect(find.byKey(const ValueKey('stop')), findsNothing);
      r.event({'kind': 'user', 'id': 'u9', 'text': 'go', 'ts': 1});
      await t.pump();
      await t.pump();
      await t.pump();
      final stop = find.byKey(const ValueKey('stop'));
      expect(stop, findsOneWidget);
      expect(t.getSize(stop), const Size(44, 44));
      expect(t.getSize(find.byKey(const ValueKey('composer'))), before);
      final mic = find.byType(RecordButton);
      expect(t.getTopLeft(mic).dy - t.getBottomLeft(stop).dy, 12);
      expect(t.getCenter(stop).dx, t.getCenter(mic).dx);
      final c = Theme.of(t.element(stop)).extension<NbColors>()!;
      final style = t.widget<IconButton>(stop).style!;
      expect(style.backgroundColor!.resolve({}), c.muted);
      await t.tap(stop);
      await t.pump();
      expect(r.sent.last, {'type': 'interrupt'});
    });

    testWidgets('a hold hides the floating paperclip with Stop', (t) async {
      await openVoice(t, events: working);
      final field = t.widget<TextField>(
        find.byType(TextField, skipOffstage: false),
      );
      final g = await t.startGesture(t.getCenter(find.byType(RecordButton)));
      await t.pump(const Duration(milliseconds: 300));
      // text that arrives under a hold (a draft restored, a refused send)
      field.controller!.text = 'kept';
      await t.pump();
      expect(find.byKey(const ValueKey('stop')), findsNothing);
      expect(find.byKey(const ValueKey('attach-floating')), findsNothing);
      await g.moveBy(const Offset(0, -90));
      await g.up();
      await t.pump();
      await t.pump();
      // locked: the turn can still be stopped, the recording keeps the paperclip away
      expect(find.byKey(const ValueKey('stop')), findsOneWidget);
      expect(find.byKey(const ValueKey('attach-floating')), findsNothing);
    });

    testWidgets('Stop is hidden during the hold and back once locked', (
      t,
    ) async {
      await openVoice(t, events: working);
      expect(find.byKey(const ValueKey('stop')), findsOneWidget);
      final g = await t.startGesture(t.getCenter(find.byType(RecordButton)));
      await t.pump(const Duration(milliseconds: 300));
      expect(find.byKey(const ValueKey('stop')), findsNothing);
      await g.moveBy(const Offset(0, -90));
      await g.up();
      await t.pump();
      await t.pump();
      expect(find.byKey(const ValueKey('stop')), findsOneWidget);
    });

    final pending = {
      'kind': 'comments',
      'items': [
        {
          'id': 'c1',
          'anchor': {
            'source': {'path': 'a.md'},
            'start': 0,
            'end': 3,
            'quote': 'foo',
            'prefix': '',
            'suffix': '',
          },
          'text': 'rename it',
          'status': 'pending',
          'createdAt': 1,
        },
      ],
      'ts': 1,
    };

    testWidgets(
      'issue 655: pending comments with an empty field: Send beside the mic, and it sends them',
      (t) async {
        await openVoice(t, protocol: 41);
        r.event(pending);
        await t.pumpAndSettle();
        expect(find.text('1 comment to send'), findsOneWidget);
        expect(find.byType(RecordButton), findsOneWidget);
        expect(
          t.widget<IconButton>(find.byKey(const ValueKey('send'))).onPressed,
          isNotNull,
        );
        await t.tap(find.byKey(const ValueKey('send')));
        await t.pump();
        await t.pump();
        final m = r.sent.single;
        expect(m['commentIds'], ['c1']);
        expect(m['text'], contains('rename it'));
      },
    );

    testWidgets('pending comments and typed text: Send alone', (t) async {
      await openVoice(t);
      r.event(pending);
      await t.pumpAndSettle();
      await t.enter('x');
      await t.pumpAndSettle();
      expect(find.byType(RecordButton), findsNothing);
      expect(
        t.widget<IconButton>(find.byKey(const ValueKey('send'))).onPressed,
        isNotNull,
      );
    });

    testWidgets(
      'a recording made with comments pending sends their ids and batch',
      (t) async {
        await openVoice(t, protocol: 41);
        r.event(pending);
        await t.pumpAndSettle();
        r.ch.onHttp = (port, method, path) async => ok();
        await record(t);
        await t.pump();
        await t.pump();
        final m = r.sent.single;
        expect(m['voice'], voice);
        expect(m['commentIds'], ['c1']);
        expect(m['text'], contains('rename it'));
        // held back from the composer meanwhile: not offered twice
        expect(find.text('1 comment to send'), findsNothing);
      },
    );

    testWidgets(
      'the batch is written when the recording leaves: a comment the desktop sent meanwhile is left out',
      (t) async {
        await openVoice(t, protocol: 41);
        r.event(pending);
        await t.pumpAndSettle();
        final up = Completer<HttpAnswer>();
        r.ch.onHttp = (port, method, path) => up.future;
        await record(t);
        // sent from the desktop while the recording uploads
        final gone = Map<String, Object?>.of(
          ((pending['items']! as List).single as Map).cast<String, Object?>(),
        )..['status'] = 'sent';
        r.event({
          'kind': 'comments',
          'items': [gone],
        });
        await t.pump();
        up.complete(ok());
        await t.pump();
        await t.pump();
        final m = r.sent.single;
        expect(m.containsKey('commentIds'), isFalse);
        expect(m['text'], '');
      },
    );

    testWidgets(
      'comments held by a recording in the outbox are not offered to a second send',
      (t) async {
        await openVoice(t, protocol: 41);
        r.event(pending);
        await t.pumpAndSettle();
        final up = Completer<HttpAnswer>();
        r.ch.onHttp = (port, method, path) => up.future;
        await record(t);
        expect(r.tab!.comments.sendable, isEmpty);
        // a comments set from the server (any) does not release them while the recording is in flight
        r.event(pending);
        await t.pump();
        expect(r.tab!.comments.sendable, isEmpty);
        expect(find.text('1 comment to send'), findsNothing);
        // the window shows it: the entry is over (its timer with it)
        up.complete(ok());
        await t.pump();
        await t.pump();
        r.event({
          'kind': 'user',
          'id': r.sent.single['id'],
          'text': '',
          'voice': voice,
          'ts': 1,
        });
        await t.pump();
      },
    );

    testWidgets(
      'a recording is uploaded, then sent as a voice message, with the pending bubble between',
      (t) async {
        await openVoice(t);
        final up = Completer<HttpAnswer>();
        r.ch.onHttp = (port, method, path) => up.future;
        await record(t);
        expect(rec.calls, ['start', 'stop']);
        expect(r.ch.requests, ['POST /voice']);
        expect(r.ch.calls.single.headers['content-type'], 'audio/wav');
        expect(r.sent, isEmpty);
        expect(find.text('Sending…'), findsOneWidget);
        up.complete(ok());
        await t.pump();
        await t.pump();
        final m = r.sent.single;
        expect(m['type'], 'send');
        expect(m['text'], '');
        expect(m['voice'], voice);
        expect(m['lang'], 'en');
        expect(m['id'], matches(RegExp(r'^[0-9a-f-]{36}$')));
        for (final k in ['force', 'images', 'commentIds']) {
          expect(m.containsKey(k), isFalse, reason: k);
        }
        // the window's user event replaces the pending bubble
        r.event({
          'kind': 'user',
          'id': m['id'],
          'text': '',
          'voice': voice,
          'ts': 1,
        });
        await t.pump();
        expect(find.text('Sending…'), findsNothing);
        expect(find.text('Transcribing…'), findsOneWidget);
      },
    );

    testWidgets(
      'the voice language chosen in Settings goes with a voice message',
      (t) async {
        final v = await VoiceLang.load(MemoryVault());
        await v.choose('ru');
        r.voiceLang = v;
        await openVoice(t);
        r.ch.onHttp = (port, method, path) async => ok();
        await record(t);
        await t.pump();
        // the app is in English; the speech is not
        expect(r.sent.single['lang'], 'ru');
      },
    );

    testWidgets('Automatic sends detect with the app language as the hint', (
      t,
    ) async {
      r.voiceLang = await VoiceLang.load(MemoryVault());
      await openVoice(t, protocol: 41);
      r.ch.onHttp = (port, method, path) async => ok();
      await record(t);
      await t.pump();
      expect(r.sent.single['lang'], 'en');
      expect(r.sent.single['detect'], isTrue);
    });

    testWidgets('a pinned language is sent as lang alone', (t) async {
      final v = await VoiceLang.load(MemoryVault());
      await v.choose('ru');
      r.voiceLang = v;
      await openVoice(t, protocol: 41);
      r.ch.onHttp = (port, method, path) async => ok();
      await record(t);
      await t.pump();
      expect(r.sent.single['lang'], 'ru');
      expect(r.sent.single.containsKey('detect'), isFalse);
    });

    testWidgets(
      'while the agent works a voice message asks; After sends it without force',
      (t) async {
        await openVoice(t, events: working);
        r.ch.onHttp = (port, method, path) async => ok();
        // Stop sits beside the mic
        expect(find.byTooltip('Stop'), findsOneWidget);
        expect(
          t.getSize(find.byKey(const ValueKey('stop'))),
          const Size(44, 44),
        );
        expect(find.byType(RecordButton), findsOneWidget);
        await record(t);
        await t.pumpAndSettle();
        expect(find.byType(AlertDialog), findsOneWidget);
        expect(r.sent, isEmpty);
        expect(r.ch.requests, isEmpty);
        await t.tapText('Send after this turn');
        await t.pump();
        await t.pump();
        expect(r.sent.single.containsKey('force'), isFalse);
        expect(r.sent.single['voice'], voice);
      },
    );

    testWidgets('while the agent works Send now puts force on the voice send', (
      t,
    ) async {
      await openVoice(t, events: working);
      r.ch.onHttp = (port, method, path) async => ok();
      await record(t);
      await t.pumpAndSettle();
      await t.tapText('Send now');
      await t.pump();
      await t.pump();
      expect(r.sent.single['force'], isTrue);
      expect(r.sent.single['voice'], voice);
      expect(r.sent.single['text'], '');
    });

    testWidgets(
      'a dismissed dialog keeps the recording as a preview; its Send asks again',
      (t) async {
        await openVoice(t, events: working);
        r.ch.onHttp = (port, method, path) async => ok();
        await record(t);
        await t.pumpAndSettle();
        await t.tap(find.text('Cancel'));
        await t.pumpAndSettle();
        expect(r.sent, isEmpty);
        expect(r.ch.requests, isEmpty);
        expect(find.byTooltip('Delete'), findsOneWidget);
        await t.tap(find.byTooltip('Send'));
        await t.pumpAndSettle();
        expect(find.byType(AlertDialog), findsOneWidget);
        await t.tapText('Send now');
        await t.pump();
        await t.pump();
        expect(r.sent.single['force'], isTrue);
      },
    );

    testWidgets('a locked recording asks on Send too', (t) async {
      await openVoice(t, events: working);
      r.ch.onHttp = (port, method, path) async => ok();
      final g = await t.startGesture(t.getCenter(find.byType(RecordButton)));
      await t.pump(const Duration(milliseconds: 300));
      await g.moveBy(const Offset(0, -90));
      await g.up();
      await t.pump();
      await t.tap(find.byTooltip('Send'));
      await t.pumpAndSettle();
      expect(find.byType(AlertDialog), findsOneWidget);
      await t.tapText('Send now');
      await t.pump();
      await t.pump();
      expect(r.sent.single['force'], isTrue);
    });

    testWidgets('a retry never asks and goes after the turn', (t) async {
      await openVoice(t, events: working);
      r.ch.onHttp = (port, method, path) async => ok();
      await record(t);
      await t.pumpAndSettle();
      await t.tapText('Send now');
      await t.pump();
      await t.pump();
      expect(r.sent.single['force'], isTrue);
      r.event({
        'kind': 'send-refused',
        'id': r.sent.single['id'],
        'reason': 'busy',
      });
      await t.pump();
      await t.tap(find.text('Retry'));
      await t.pump();
      await t.pump();
      expect(find.byType(AlertDialog), findsNothing);
      expect(r.sent, hasLength(2));
      expect(r.sent.last.containsKey('force'), isFalse);
    });

    testWidgets('an idle agent: no dialog, as before', (t) async {
      await openVoice(t);
      r.ch.onHttp = (port, method, path) async => ok();
      await record(t);
      expect(find.byType(AlertDialog), findsNothing);
      expect(r.sent.single.containsKey('force'), isFalse);
    });

    testWidgets(
      'a failed upload stays as a bubble with Retry and is sent after it',
      (t) async {
        await openVoice(t);
        r.ch.onHttp = (port, method, path) async => refuse(500);
        await record(t);
        expect(r.sent, isEmpty);
        expect(find.text('Could not send the recording'), findsOneWidget);
        r.ch.onHttp = (port, method, path) async => ok();
        await t.tap(find.text('Retry'));
        await t.pump();
        await t.pump();
        expect(r.sent.single['voice'], voice);
        expect(r.ch.requests, ['POST /voice', 'POST /voice']);
      },
    );

    testWidgets(
      'a send the window does not take stays as a bubble with Retry',
      (t) async {
        await openVoice(t);
        r.ch.onHttp = (port, method, path) async => ok();
        await record(t);
        final id = r.sent.single['id'];
        r.event({'kind': 'send-refused', 'id': id, 'reason': 'switching'});
        await t.pump();
        expect(find.text('Could not send the recording'), findsOneWidget);
        await t.tap(find.text('Retry'));
        await t.pump();
        expect(r.sent, hasLength(2));
        expect(r.sent.last['id'], isNot(id));
        // no second upload: the host has the recording
        expect(r.ch.requests, ['POST /voice']);
      },
    );

    testWidgets('a queued voice keeps the language it was recorded in', (
      t,
    ) async {
      final v = await VoiceLang.load(MemoryVault());
      await v.choose('ru');
      r.voiceLang = v;
      await openVoice(t);
      r.ch.onHttp = (port, method, path) async => refuse(500);
      await record(t);
      expect(find.text('Could not send the recording'), findsOneWidget);
      await v.choose('en');
      r.ch.onHttp = (port, method, path) async => ok();
      await t.tap(find.text('Retry'));
      await t.pump();
      await t.pump();
      expect(r.sent.single['lang'], 'ru');
    });

    testWidgets(
      'leaving the chat keeps a failed voice message: it is there, with Retry, when the chat opens again',
      (t) async {
        await openVoice(t);
        r.ch.onHttp = (port, method, path) async => refuse(500);
        await record(t);
        expect(find.text('Could not send the recording'), findsOneWidget);
        // back out of the chat: the route and its tab are gone
        await t.pumpWidget(const SizedBox());
        r.dispose();
        // the same app run: its stores stay
        r = Rig()..stores = r.stores;
        await r.open(
          t,
          keepStore: true,
          hello: {
            'kind': 'hello',
            'protocol': 41,
            'capabilities': Rig.caps(dictation: 'whisper'),
          },
        );
        expect(find.text('Could not send the recording'), findsOneWidget);
        r.ch.onHttp = (port, method, path) async => ok();
        await t.tap(find.text('Retry'));
        await t.pump();
        await t.pump();
        expect(r.sent.single['voice'], voice);
      },
    );

    testWidgets(
      'leaving the chat while the recording uploads: it goes out when the chat opens again',
      (t) async {
        await openVoice(t);
        final up = Completer<HttpAnswer>();
        r.ch.onHttp = (port, method, path) => up.future;
        await record(t);
        await t.pumpWidget(const SizedBox());
        up.complete(ok());
        await t.pump();
        r.dispose();
        // the same app run: its stores stay
        r = Rig()..stores = r.stores;
        await r.open(
          t,
          keepStore: true,
          hello: {
            'kind': 'hello',
            'protocol': 41,
            'capabilities': Rig.caps(dictation: 'whisper'),
          },
        );
        await t.pump();
        await t.pump();
        expect(r.sent.single['voice'], voice);
        expect(r.sent.single['text'], '');
      },
    );

    Future<void> lockedPreview(WidgetTester t) async {
      final g = await t.startGesture(t.getCenter(find.byType(RecordButton)));
      await t.pump(const Duration(milliseconds: 300));
      await g.moveBy(const Offset(0, -90));
      await g.up();
      await t.pump();
    }

    testWidgets(
      'leaving the chat with a locked recording asks; Delete drops it',
      (t) async {
        await openVoice(t);
        await lockedPreview(t);
        await t.binding.handlePopRoute();
        await t.pumpAndSettle();
        expect(find.text('Send the voice message?'), findsOneWidget);
        // the recording stopped into the preview, not lost
        expect(rec.calls, ['start', 'stop']);
        await t.tap(find.text('Delete'));
        await t.pumpAndSettle();
        expect(r.ch.requests, isEmpty);
        expect(find.byType(RecordButton), findsOneWidget);
        expect(find.text('Send the voice message?'), findsNothing);
      },
    );

    testWidgets('leaving the chat with a recording: Send sends it', (t) async {
      await openVoice(t);
      r.ch.onHttp = (port, method, path) async => ok();
      await lockedPreview(t);
      await t.binding.handlePopRoute();
      await t.pumpAndSettle();
      await t.tap(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.text('Send'),
        ),
      );
      await t.pump();
      await t.pump();
      expect(r.sent.single['voice'], voice);
    });

    testWidgets('Cancel in that question stays with the recording', (t) async {
      await openVoice(t);
      await lockedPreview(t);
      await t.binding.handlePopRoute();
      await t.pumpAndSettle();
      await t.tap(find.text('Cancel'));
      await t.pumpAndSettle();
      expect(find.byType(RecordRow), findsOneWidget);
      expect(r.sent, isEmpty);
    });

    testWidgets(
      'the recording takes the field row; locked and stopped it shows its preview',
      (t) async {
        await openVoice(t);
        r.ch.onHttp = (port, method, path) async => ok();
        final g = await t.startGesture(t.getCenter(find.byType(RecordButton)));
        await t.pump(const Duration(milliseconds: 300));
        expect(find.text('Slide to cancel'), findsOneWidget);
        await g.moveBy(const Offset(0, -90));
        await g.up();
        await t.pump();
        await t.tap(find.byTooltip('Stop'));
        await t.pump();
        expect(find.byType(RecordRow), findsOneWidget);
        expect(find.byTooltip('Delete'), findsOneWidget);
        await t.tap(find.byTooltip('Send'));
        await t.pump();
        await t.pump();
        expect(r.sent.single['voice'], voice);
      },
    );

    testWidgets(
      'the keyboard stays up while recording, so the mic stays under the '
      'finger; keys typed meanwhile leave the draft as it was',
      (t) async {
        await openVoice(t);
        await t.tap(find.byType(TextField));
        await t.pump();
        expect(t.testTextInput.isVisible, isTrue);
        final g = await t.startGesture(t.getCenter(find.byType(RecordButton)));
        await t.pump(const Duration(milliseconds: 300));
        expect(find.text('Slide to cancel'), findsOneWidget);
        expect(t.testTextInput.isVisible, isTrue);
        t.testTextInput.enterText('typed while recording');
        await t.pump();
        await g.moveBy(const Offset(-300, 0));
        await g.up();
        await t.pumpAndSettle();
        expect(find.byType(RecordRow), findsNothing);
        expect(t.testTextInput.isVisible, isTrue);
        expect(
          t.widget<TextField>(find.byType(TextField)).controller!.text,
          '',
        );
      },
    );
  });

  group('the trailing controls of the field', () {
    Rect field(WidgetTester t) => t.getRect(
      find.descendant(
        of: find.byKey(const ValueKey('composer')),
        matching: find.byWidgetPredicate(
          (w) => w is Container && w.constraints?.minHeight == 46,
        ),
      ),
    );

    testWidgets('on one line they are centred and inset evenly', (t) async {
      await r.open(t);
      final box = field(t);
      // the hint sits on the middle line of the field too
      expect(
        t.getRect(find.text('Message')).center.dy,
        closeTo(box.center.dy, 1),
      );
      final action = t.getRect(find.byKey(const ValueKey('mic')));
      final clip = t.getRect(find.byKey(const ValueKey('attach')));
      expect(action.center.dy, closeTo(box.center.dy, 0.5));
      expect(clip.center.dy, closeTo(action.center.dy, 0.5));
      final top = action.top - box.top;
      expect(box.right - action.right, closeTo(top, 0.5));
      expect(box.bottom - action.bottom, closeTo(top, 0.5));
      expect(action.left - clip.right, closeTo(8, 0.5));
    });

    testWidgets('typed, Send has the same insets', (t) async {
      await r.open(t);
      await t.enter('x');
      final box = field(t);
      final action = t.getRect(find.byKey(const ValueKey('send')));
      final top = action.top - box.top;
      expect(box.right - action.right, closeTo(top, 0.5));
      expect(box.bottom - action.bottom, closeTo(top, 0.5));
    });

    testWidgets('as the field grows they stay at the bottom line', (t) async {
      await r.open(t);
      await t.enter('x\ny\nz');
      final box = field(t);
      final action = t.getRect(find.byKey(const ValueKey('send')));
      expect(box.bottom - action.bottom, closeTo(action.top - box.top, 100));
      expect(box.bottom - action.bottom, lessThan(8));
      expect(box.height, greaterThan(70));
    });
  });
}
