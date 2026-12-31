import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/feed.dart';
import 'package:nb_app/chat/window_tab.dart';
import 'package:nb_app/hosts/host_link.dart';
import 'package:nb_app/notify/visible.dart';
import 'package:nb_app/sdk.dart';
import 'package:nb_app/store/hosts.dart';
import 'package:nb_app/store/vault.dart';
import 'package:nb_channel/nb_channel.dart';
import 'package:nb_protocol/nb_protocol.dart';

import 'support/fakes.dart';
import 'support/voice_fakes.dart';
import 'support/rig.dart' show Rig;

Future<void> settle() async {
  for (var i = 0; i < 8; i++) {
    await Future<void>.delayed(Duration.zero);
  }
}

Map<String, Object?> replay(List<Map<String, Object?>> events) => {
  'kind': 'replay',
  'events': events,
};
Map<String, Object?> user(String id) => {
  'kind': 'user',
  'id': id,
  'text': id,
  'ts': 1,
  'historic': true,
};

void main() {
  late FakeFactory f;
  late HostLink link;
  late FakeChannel ch;
  late WindowTab tab;
  late AppStores stores;

  setUp(() async {
    // the comment queues are the app's: each test starts with empty ones
    stores = await memoryStores();
    f = FakeFactory();
    ch = FakeChannel([window(4791, '/p')]);
    f.results.add(ch);
    link = HostLink(
      PairedHost(
        id: b64u(List.filled(32, 1)),
        relay: Uri.parse('wss://r.example'),
        label: 'h',
        pairedAt: DateTime(2026),
      ),
      f.factory,
      await Identity.load(MemoryVault()),
      sleep: (_) => Completer<void>().future,
    )..start();
    await settle();
    tab = WindowTab(
      link,
      window(4791, '/p'),
      stores: stores,
      retry: (_) async {},
    );
    await settle();
  });

  tearDown(() {
    tab.dispose();
    link.dispose();
  });

  test('opens /ws?held=1 and waits for the replay', () async {
    expect(ch.wsOpens.single['path'], '/ws?held=1');
    expect(tab.connection.state, TabState.connecting);
    ch.event(ch.lastWsId, {
      'kind': 'hello',
      'protocol': floor.protocol,
      'capabilities': Rig.caps(),
    });
    ch.event(ch.lastWsId, replay([user('u1')]));
    await settle();
    expect(tab.connection.state, TabState.open);
    expect(tab.windowState.feed.items.single, isA<UserItem>());
    expect(tab.connection.protocol, floor.protocol);
  });

  test(
    'looking (issue 174): on with the app shown and this chat in it, off when hidden, again on each socket',
    () async {
      final visible = AppVisible.test();
      final seen = WindowTab(
        link,
        window(4791, '/p'),
        stores: stores,
        visible: visible,
        retry: (_) async {},
      );
      addTearDown(seen.dispose);
      await settle();
      List<Object?> looks() => [
        for (final m in ch.sentOn(ch.lastWsId))
          if (m['type'] == 'looking') m['on'],
      ];
      ch.event(ch.lastWsId, replay([]));
      ch.event(ch.lastWsId, {
        'kind': 'hello',
        'protocol': floor.protocol,
        'capabilities': Rig.caps(),
      });
      await settle();
      expect(looks(), [false], reason: 'its chat is not open yet');
      visible.open(link.host.id, seen.connection.key);
      await settle();
      expect(looks(), [false, true]);
      List<Object?> drafts() => [
        for (final m in ch.sentOn(ch.lastWsId))
          if (m['type'] == 'draft') m['text'],
      ];
      seen.draft.text.text = 't'; // written at once
      seen.draft.text.text = 'typed'; // held by the throttle
      expect(drafts(), ['t']);
      visible.visible = false;
      await settle();
      expect(looks(), [false, true, false]);
      expect(drafts(), ['t', 'typed'], reason: 'written as the app goes');
      visible.visible = true;
      ch.host(Close(ch.lastWsId, 1006));
      await settle();
      ch.event(ch.lastWsId, replay([]));
      ch.event(ch.lastWsId, {
        'kind': 'hello',
        'protocol': floor.protocol,
        'capabilities': Rig.caps(),
      });
      await settle();
      expect(looks(), [true], reason: 'told again on the new socket');
    },
  );

  test('reconnect replaces the feed', () async {
    ch.event(ch.lastWsId, replay([user('u1')]));
    await settle();
    // the network drops; the link comes back on a new channel
    final ch2 = FakeChannel([window(4791, '/p')]);
    f.results.add(ch2);
    ch.drop();
    await settle();
    expect(tab.connection.state, TabState.offline);
    expect(
      tab.windowState.feed.items,
      hasLength(1),
      reason: 'what arrived stays readable',
    );
    // the link's backoff sleeps forever in this test: let it go now
    link.stop();
    link.start();
    await settle();
    expect(ch2.wsOpens.single['path'], '/ws?held=1');
    ch2.event(ch2.lastWsId, replay([user('u1'), user('u2')]));
    await settle();
    expect(tab.windowState.feed.items.map((i) => (i as UserItem).id), [
      'u1',
      'u2',
    ]);
  });

  test(
    'issue 494: changes made while the socket was down go once on the next one, after its hello',
    () async {
      final told = <void>[];
      final sub = tab.comments.changedElsewhere.listen(told.add);
      Future<void> connect(int id) async {
        ch.event(id, replay([]));
        ch.event(id, {'kind': 'comments', 'items': <Object?>[]});
        ch.event(id, {
          'kind': 'hello',
          'protocol': 41,
          'capabilities': Rig.caps(),
        });
        await settle();
      }

      await connect(ch.lastWsId);
      final first = ch.lastWsId;
      ch.host(Close(first, 1006));
      await settle();
      final x = Comment.fromJson({
        'id': 'x',
        'anchor': {
          'source': {'kind': 'file', 'path': 'a.md'},
          'start': 0,
          'end': 1,
          'quote': 'q',
          'prefix': '',
          'suffix': '',
        },
        'text': 't',
        'status': 'pending',
        'createdAt': 1,
      });
      tab.comments.add(x.anchor, 'offline', null, id: 'x');
      tab.comments.remove('x');
      await settle();
      expect(ch.lastWsId, isNot(first), reason: 'the tab reopened its socket');
      ch.event(ch.lastWsId, replay([]));
      ch.event(ch.lastWsId, {'kind': 'comments', 'items': <Object?>[]});
      await settle();
      expect(
        ch.sentOn(ch.lastWsId).where((m) => m['type'] == 'comment-op'),
        isEmpty,
        reason: 'nothing goes before the hello',
      );
      ch.event(ch.lastWsId, {
        'kind': 'hello',
        'protocol': 41,
        'capabilities': Rig.caps(),
      });
      await settle();
      final ops = [
        for (final m in ch.sentOn(ch.lastWsId))
          if (m['type'] == 'comment-op')
            ((m['ops'] as List).single as Map)['op'],
      ];
      expect(ops, ['add', 'remove']);
      expect(told, isEmpty);
      await sub.cancel();
    },
  );

  test('4904 waits until the window is listed again, then reopens', () async {
    ch.event(ch.lastWsId, replay([user('u1')]));
    await settle();
    ch.push([]);
    ch.host(Close(ch.lastWsId, 4904));
    await settle();
    expect(tab.connection.state, TabState.gone);
    expect(ch.wsOpens, hasLength(1));
    expect(tab.windowState.feed.items, hasLength(1));
    ch.push([window(4791, '/p')]);
    await settle();
    expect(ch.wsOpens, hasLength(2));
  });

  test(
    'a window that restarts on another port keeps its chat: the tab follows its id (issue 511)',
    () async {
      const id = 'claude:0123456789abcdef';
      ch.push([window(4791, '/p', id: id)]);
      await settle();
      final own = WindowTab(
        link,
        window(4791, '/p', id: id),
        stores: stores,
        retry: (_) async {},
      );
      await settle();
      ch.event(ch.lastWsId, replay([user('u1')]));
      await settle();
      expect(own.connection.state, TabState.open);
      ch.push([]);
      ch.host(Close(ch.lastWsId, 4904));
      await settle();
      expect(own.connection.state, TabState.gone);
      ch.push([window(4795, '/p', id: id)]);
      await settle();
      expect(ch.wsOpens.last['port'], 4795);
      expect((own.connection.key, own.connection.address.port), (id, 4795));
      expect(own.windowState.feed.items, hasLength(1), reason: 'the same chat');
      own.dispose();
    },
  );

  group('two windows of one folder and agent (issue 511)', () {
    const id = 'claude:0123456789abcdef';

    test(
      'a second one on a lower port takes the bare id: the open chat stays on its own',
      () async {
        ch.push([window(4792, '/p', id: id)]);
        await settle();
        final own = WindowTab(
          link,
          window(4792, '/p', id: id),
          stores: stores,
          retry: (_) async {},
        );
        await settle();
        ch.push([
          window(4791, '/p', id: id),
          window(4792, '/p', id: '$id:4792'),
        ]);
        await settle();
        expect(own.connection.address.port, 4792);
        expect(own.connection.window!.port, 4792);
        own.dispose();
      },
    );

    test(
      'the lower one leaves: the other takes the bare id and the chat on it stays',
      () async {
        ch.push([
          window(4791, '/p', id: id),
          window(4792, '/p', id: '$id:4792'),
        ]);
        await settle();
        final own = WindowTab(
          link,
          window(4792, '/p', id: '$id:4792'),
          stores: stores,
          retry: (_) async {},
        );
        await settle();
        ch.push([window(4792, '/p', id: id)]);
        await settle();
        expect(own.connection.window!.port, 4792);
        // and it still follows its window when that restarts on another port
        ch.event(ch.lastWsId, replay([]));
        await settle();
        ch.push([]);
        ch.host(Close(ch.lastWsId, 4904));
        await settle();
        ch.push([window(4795, '/p', id: id)]);
        await settle();
        expect(own.connection.address.port, 4795);
        expect(ch.wsOpens.last['port'], 4795);
        own.dispose();
      },
    );
  });

  test(
    'two agents of one folder on one port: the chat stays on its own, also once it is gone (issue 949)',
    () async {
      const id = 'claude:0123456789abcdef';
      final first = window(4791, '/p', id: id, agent: 'claude-aaaaaa');
      final second = window(
        4791,
        '/p',
        id: '$id:claude-bbbbbb',
        agent: 'claude-bbbbbb',
      );
      ch.push([first, second]);
      await settle();
      final own = WindowTab(link, second, stores: stores, retry: (_) async {});
      await settle();
      expect(ch.wsOpens.last['path'], startsWith('/a/claude-bbbbbb/'));
      expect(own.connection.key, second.key);
      // its agent closes: the other conversation is not this chat's
      ch.push([first]);
      ch.host(Close(ch.lastWsId, 4904));
      await settle();
      final opens = ch.wsOpens.length;
      ch.push([window(4791, '/p', id: id, agent: 'claude-aaaaaa', busy: true)]);
      await settle();
      expect(own.connection.state, TabState.gone);
      expect(own.connection.window, isNull);
      expect(ch.wsOpens, hasLength(opens));
      // the first closed instead: the second takes the bare id, and the chat follows it
      ch.push([window(4791, '/p', id: id, agent: 'claude-bbbbbb')]);
      await settle();
      expect(own.connection.key, id);
      expect(ch.wsOpens.last['path'], startsWith('/a/claude-bbbbbb/'));
      own.dispose();
    },
  );

  group('a switch asked for here (issue 949)', () {
    Map<String, Object?> session(String? id) => {
      'kind': 'session',
      'id': id,
      'root': '/p',
      'title': null,
      'model': null,
    };
    late List<String?> ended;
    Future<void> ask() async {
      ch.event(ch.lastWsId, replay([session('s1')]));
      await settle();
      ended = [];
      unawaited(tab.windowState.switchSession('s2', '/p').then(ended.add));
      await settle();
      expect(ch.sentOn(ch.lastWsId).last, {
        'type': 'switch',
        'id': 's2',
        'dir': '/p',
      });
      expect(tab.windowState.switching, isTrue);
      expect(ended, isEmpty);
    }

    test('it ends when the emptied window names the new session', () async {
      await ask();
      ch.event(ch.lastWsId, session('s1')); // a title refresh of the old one
      ch.event(ch.lastWsId, replay([]));
      await settle();
      expect(tab.windowState.switching, isTrue);
      expect(ended, isEmpty);
      ch.event(ch.lastWsId, session('s2'));
      await settle();
      expect(tab.windowState.switching, isFalse);
      expect(ended, [null]);
    });

    test('a refusal ends it with why; another error does not', () async {
      await ask();
      ch.event(ch.lastWsId, {
        'kind': 'server-error',
        'where': 'stats',
        'message': 'x',
      });
      await settle();
      expect(ended, isEmpty);
      ch.event(ch.lastWsId, {
        'kind': 'server-error',
        'where': 'switch',
        'message': 'the agent is busy',
      });
      await settle();
      expect(ended, ['the agent is busy']);
      expect(tab.windowState.switching, isFalse);
    });

    test(
      'a dropped socket ends it; closed or offline it does not go',
      () async {
        await ask();
        ch.host(Close(ch.lastWsId, 1006));
        await settle();
        expect(tab.windowState.switching, isFalse);
        expect(await tab.windowState.switchSession(null, '/p'), '');
      },
    );
  });

  test('send writes JSON on the stream only while open', () async {
    tab.connection.send(const ClientMessageInterrupt());
    await settle();
    expect(ch.sentOn(ch.lastWsId), isEmpty);
    ch.event(ch.lastWsId, replay([]));
    await settle();
    tab.connection.send(const ClientMessageInterrupt());
    await settle();
    expect(ch.sentOn(ch.lastWsId).single, {'type': 'interrupt'});
  });

  test('models, model and send-refused are kept', () async {
    ch.event(ch.lastWsId, replay([]));
    ch.event(ch.lastWsId, {
      'kind': 'models',
      'models': [
        {
          'value': 'opus',
          'name': 'Opus',
          'description': 'd',
          'efforts': ['low', 'high'],
        },
      ],
    });
    ch.event(ch.lastWsId, {'kind': 'model', 'model': 'opus', 'effort': 'high'});
    final refused = tab.windowState.refusals.first;
    ch.event(ch.lastWsId, {
      'kind': 'send-refused',
      'id': 's1',
      'reason': 'busy',
    });
    await settle();
    expect(tab.windowState.models.single.value, 'opus');
    expect(
      (tab.windowState.model, tab.windowState.effort),
      ('opus', AgentEffort.high),
    );
    expect((await refused).id, 's1');
  });

  test('4904 with the port still listed waits for a fresh list', () async {
    ch.event(ch.lastWsId, replay([]));
    await settle();
    ch.host(Close(ch.lastWsId, 4904));
    await settle();
    expect(tab.connection.state, TabState.gone);
    expect(
      ch.wsOpens,
      hasLength(1),
      reason: 'no tight reopen loop on a list from before the close',
    );
    ch.push([window(4791, '/p')]);
    await settle();
    expect(ch.wsOpens, hasLength(2));
  });

  group('permission mode', () {
    Map<String, Object?> caps() => {
      'compact': true,
      'clear': true,
      'modes': ['default', 'plan'],
      'usage': true,
      'fileSuggestions': true,
      'fork': false,
      'idleCompact': true,
      'models': true,
    };

    Future<void> open(Map<String, Object?> c) async {
      ch.event(ch.lastWsId, {
        'kind': 'hello',
        'protocol': 41,
        'capabilities': c,
      });
      ch.event(ch.lastWsId, replay([]));
      await settle();
    }

    test(
      'a mode event sets the mode and notifies, also before the replay',
      () async {
        var n = 0;
        tab.addListener(() => n++);
        expect(tab.windowState.mode, isNull);
        ch.event(ch.lastWsId, {'kind': 'mode', 'mode': 'plan'});
        await settle();
        expect(tab.windowState.mode, AgentMode.plan);
        expect(n, greaterThan(0));
        ch.event(ch.lastWsId, replay([]));
        await settle();
        expect(tab.windowState.mode, AgentMode.plan);
        ch.event(ch.lastWsId, {'kind': 'mode', 'mode': 'default', 'ack': 'x'});
        await settle();
        expect(tab.windowState.mode, AgentMode.default_);
      },
    );

    test('setMode sends the id and leaves the mode until the event', () async {
      await open(caps());
      ch.event(ch.lastWsId, {'kind': 'mode', 'mode': 'default'});
      await settle();
      expect(tab.windowState.setMode(AgentMode.plan), isTrue);
      await settle();
      final m = ch.sentOn(ch.lastWsId).single;
      expect(m['type'], 'mode');
      expect(m['mode'], 'plan');
      expect(m['id'], matches(RegExp(r'^[0-9a-f-]{36}$')));
      expect(tab.windowState.mode, AgentMode.default_);
      ch.event(ch.lastWsId, {'kind': 'mode', 'mode': 'plan', 'ack': m['id']});
      await settle();
      expect(tab.windowState.mode, AgentMode.plan);
    });

    test('setMode on a window the tab does not own sends nothing', () async {
      expect(tab.windowState.setMode(AgentMode.plan), isFalse);
    });
  });

  test(
    'a tab on its way out leaves the outbox of the tab that replaced it alone',
    () async {
      final old = ch.lastWsId;
      ch.event(old, replay([]));
      await settle();
      final next = WindowTab(
        link,
        window(4791, '/p'),
        stores: stores,
        retry: (_) async {},
      );
      addTearDown(next.dispose);
      await settle();
      ch.event(ch.lastWsId, replay([]));
      await settle();
      expect(identical(next.voiceOutbox, tab.voiceOutbox), isTrue);
      const v = Voice(id: 'v1', ms: 1000, wave: [1]);
      expect(next.voiceOutbox.retryVoice(v, 'en'), isTrue);
      // the old tab's socket still talks during the pop transition
      ch.event(old, replay([]));
      await settle();
      expect(next.voiceOutbox.isRetrying('v1'), isTrue);
    },
  );

  group('send', () {
    // the replay leaves the agent working: a user message with no reply yet
    Future<void> openBusy({bool busy = true, num protocol = 41}) async {
      ch.event(ch.lastWsId, {
        'kind': 'hello',
        'protocol': protocol,
        'capabilities': Rig.caps(),
      });
      ch.event(
        ch.lastWsId,
        replay([
          if (busy) {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
        ]),
      );
      await settle();
    }

    List<Map<String, Object?>> sends() => [
      for (final m in ch.sentOn(ch.lastWsId))
        if (m['type'] == 'send') m,
    ];

    Comment pending(String id) => tab.comments.add(
      const TextAnchor(
        source: AnchorSourceFile(path: 'docs/plan.md'),
        start: 0,
        end: 1,
        quote: 'q',
        prefix: '',
        suffix: '',
      ),
      'note $id',
      null,
      id: id,
    );

    test('an idle agent is not asked; the text goes as it is', () async {
      await openBusy(busy: false);
      var asked = 0;
      final r = await tab.send(
        'Next step',
        lang: 'en',
        ask: () async {
          asked++;
          return true;
        },
      );
      expect(asked, 0);
      final m = sends().single;
      expect(
        (m['id'], m['text'], m.containsKey('force')),
        (r!.id, 'Next step', false),
      );
    });

    test(
      'a working agent is asked: now forces, after waits, dismissed sends nothing',
      () async {
        await openBusy();
        expect(await tab.send('x', lang: 'en', ask: () async => null), isNull);
        expect(sends(), isEmpty);
        await tab.send('after', lang: 'en', ask: () async => false);
        await tab.send('now', lang: 'en', ask: () async => true);
        expect(
          [for (final m in sends()) (m['text'], m['force'])],
          [('after', null), ('now', true)],
        );
      },
    );

    test(
      'the pending comments ride along, read after the question, and are sending',
      () async {
        await openBusy();
        pending('c1');
        final r = await tab.send(
          '',
          lang: 'en',
          ask: () async {
            pending('c2'); // added while the question was up
            return false;
          },
        );
        expect(r!.comments, {'c1', 'c2'});
        expect(sends().single['commentIds'], ['c1', 'c2']);
        expect(sends().single['text'], contains('note c2'));
        expect(tab.comments.sendable, isEmpty);
      },
    );

    test('nothing to send sends nothing', () async {
      await openBusy(busy: false);
      expect(await tab.send('', lang: 'en', ask: () async => true), isNull);
      expect(sends(), isEmpty);
    });

    test(
      'a recording goes to the outbox with the comment ids; dismissed, it does not',
      () async {
        await openBusy();
        pending('c1');
        final wav = Uint8List(64);
        expect(
          await tab.sendVoice(
            wav,
            'en',
            detect: false,
            commentLang: 'en',
            ask: () async => null,
          ),
          isFalse,
        );
        expect(tab.voiceOutbox.entries, isEmpty);
        expect(
          await tab.sendVoice(
            wav,
            'en',
            detect: false,
            commentLang: 'en',
            ask: () async => true,
          ),
          isTrue,
        );
        final e = tab.voiceOutbox.entries.single;
        expect(e.force, isTrue);
        expect(e.commentIds, ['c1']);
      },
    );
  });
}
