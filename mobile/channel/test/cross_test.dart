// The phone's channel against the real Go relay and the real Node connector (server/src/remote/crossHost.ts).
@Tags(['cross'])
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart' show Sha1;
import 'package:nb_channel/nb_channel.dart';
import 'package:nb_protocol/nb_protocol.dart';
import 'package:test/test.dart';

class Host {
  Host._(this._p, this._lines);
  final Process _p;
  final StreamIterator<String> _lines;

  static Future<Host> start(String home) async {
    final p = await Process.start(
      'node',
      ['server/src/remote/crossHost.ts'],
      workingDirectory: '../..',
      environment: {'NOTA_BENE_HOME': home},
    );
    p.stderr.transform(utf8.decoder).listen(stderr.write);
    return Host._(
      p,
      StreamIterator(
        p.stdout.transform(utf8.decoder).transform(const LineSplitter()),
      ),
    );
  }

  Future<Map<String, Object?>> next([String? t]) async {
    for (;;) {
      if (!await _lines.moveNext().timeout(const Duration(seconds: 60))) {
        throw StateError('crossHost exited');
      }
      final m = jsonDecode(_lines.current) as Map<String, Object?>;
      if (m['t'] == 'error') throw StateError('crossHost: ${m['message']}');
      if (t == null || m['t'] == t) return m;
    }
  }

  void send(Map<String, Object?> m) => _p.stdin.writeln(jsonEncode(m));

  Future<void> stop() async {
    send({'op': 'stop'});
    await _p.exitCode.timeout(
      const Duration(seconds: 20),
      onTimeout: () {
        _p.kill();
        return -1;
      },
    );
  }
}

String uuid() {
  final r = Random.secure();
  return List.generate(
    16,
    (_) => r.nextInt(256).toRadixString(16).padLeft(2, '0'),
  ).join();
}

void main() {
  late Directory home;
  late Host host;
  late int port;
  late String root, later;
  late KeyPair key;
  late Uri relay;
  late Uint8List hostPub;
  String? deviceId;
  // the server's agent: its streams are under /a/<agent>
  late HostWindow win;

  setUpAll(() async {
    home = await Directory.systemTemp.createTemp('nb-cross-home-');
    host = await Host.start(home.path);
    final ready = await host.next('ready');
    port = ready['port'] as int;
    root = ready['root'] as String;
    later = ready['later'] as String;
    key = await generateKeyPair();
  });

  tearDownAll(() async {
    await host.stop();
    await home.delete(recursive: true);
  });

  test('pairs with a QR code and lists the window', () async {
    host.send({'op': 'pair'});
    final p = parsePairUri((await host.next('code'))['uri'] as String);
    relay = p.relay;
    hostPub = p.hostPub;
    final ch = await Channel.connect(
      relay: relay,
      hostPub: hostPub,
      key: key,
      ticket: await pairTicket(p.secret),
      hello: {
        'v': 1,
        'name': 'Test phone',
        'pair': b64u(await pairProof(p.secret, key.pub)),
      },
    );
    deviceId = (await host.next('paired'))['id'] as String;
    final list = await ch.windows.firstWhere((l) => l.isNotEmpty);
    expect(list.single.port, port);
    expect(list.single.agent, isNotNull);
    win = list.single;
    expect(list.single.provider, AgentProvider.claude);
    // the stable id, the hash of the folder (server/src/windows.ts windowKey)
    final hash = (await Sha1().hash(utf8.encode(root))).bytes
        .map((b) => b.toRadixString(16).padLeft(2, '0'))
        .join()
        .substring(0, 16);
    expect(list.single.key, 'claude:$hash');
    await ch.close();
  });

  test(
    'the welcome names the computer and the windows can be asked again',
    () async {
      final ch = await Channel.connect(
        relay: relay,
        hostPub: hostPub,
        key: key,
      );
      expect(ch.hostName, isNotNull);
      expect(ch.hostName, isNot(endsWith('.local')));
      final again = await ch.refreshWindows();
      expect(again.single.port, port);
      await ch.close();
    },
  );

  test('reconnects with the saved pairing and talks HTTP', () async {
    final ch = await Channel.connect(relay: relay, hostPub: hostPub, key: key);
    final info = await ch.http(port, 'GET', '/info');
    expect(info.status, 200);
    expect(jsonDecode(utf8.decode(info.body)), contains('root'));
    final part = await ch.http(
      port,
      'GET',
      win.address.at('/file?path=notes.md'),
      headers: {'range': 'bytes=9-28'},
    );
    expect(part.status, 206);
    expect(utf8.decode(part.body), 'remote-cross-content');
    final big = await ch.http(
      port,
      'GET',
      win.address.at('/file?path=big.bin'),
    );
    expect(big.status, 200);
    expect(big.body.length, 700 * 1024);
    expect(
      [for (var i = 0; i < big.body.length; i += 4099) big.body[i]],
      [for (var i = 0; i < big.body.length; i += 4099) i % 251],
    );
    await ch.close();
  });

  test('a ranged file streams to a slow reader', () async {
    final ch = await Channel.connect(relay: relay, hostPub: hostPub, key: key);
    final a = await ch.httpStream(
      port,
      'GET',
      win.address.at('/file?path=big.bin'),
      headers: {'range': 'bytes=1000-599999'},
    );
    expect(a.status, 206);
    expect(a.headers['content-range'], 'bytes 1000-599999/${700 * 1024}');
    final got = BytesBuilder(copy: false);
    await for (final c in a.body) {
      got.add(c);
      await Future<void>.delayed(
        const Duration(milliseconds: 5),
      ); // a player reading slower than the host sends
    }
    final b = got.takeBytes();
    expect(b.length, 599000);
    expect(
      [for (var i = 0; i < b.length; i += 4099) b[i]],
      [for (var i = 0; i < b.length; i += 4099) (i + 1000) % 251],
    );
    await ch.close();
  });

  test('a ws tab gets replay and hello', () async {
    final ch = await Channel.connect(relay: relay, hostPub: hostPub, key: key);
    final s = ch.ws(port, win.address.at('/ws?tab=${uuid()}'));
    final events = s.messages
        .where((m) => !m.binary)
        .map((m) => ServerEvent.fromJson(jsonDecode(utf8.decode(m.data))));
    final seen = await events
        .take(12)
        .takeWhile((e) => e is! ServerEventHello)
        .toList();
    expect(seen.first, isA<ServerEventReplay>());
    await ch.close();
  });

  test('a relay restart closes the channel and a new one works', () async {
    final ch = await Channel.connect(relay: relay, hostPub: hostPub, key: key);
    host.send({'op': 'restart-relay'});
    await host.next('restarted');
    await ch.closed.timeout(const Duration(seconds: 10));
    // the connector needs a moment to come back online
    Channel? again;
    for (var i = 0; again == null && i < 50; i++) {
      try {
        again = await Channel.connect(relay: relay, hostPub: hostPub, key: key);
      } on ChannelError {
        await Future<void>.delayed(const Duration(milliseconds: 200));
      }
    }
    expect(again, isNotNull);
    expect(await again!.windows.firstWhere((l) => l.isNotEmpty), hasLength(1));
    await again.close();
  });

  test('a refused connect leaves no unhandled error behind', () async {
    final errors = <Object>[];
    final free = await ServerSocket.bind('127.0.0.1', 0);
    final port = free.port;
    await free.close();
    await runZonedGuarded(() async {
      await expectLater(
        Channel.connect(
          relay: Uri.parse('ws://127.0.0.1:$port'),
          hostPub: hostPub,
          key: key,
        ),
        throwsA(isA<ChannelError>()),
      );
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }, (e, _) => errors.add(e));
    expect(errors, isEmpty);
  });

  test('a relay that goes silent is dropped within the ping interval', () async {
    // a server that completes the WebSocket upgrade and then never answers anything, not even a ping
    final srv = await ServerSocket.bind('127.0.0.1', 0);
    srv.listen((sock) {
      var upgraded = false;
      sock.listen((req) async {
        if (upgraded) return; // pings and all: never answered
        upgraded = true;
        final key = RegExp(
          r'Sec-WebSocket-Key: (\S+)',
          caseSensitive: false,
        ).firstMatch(ascii.decode(req))![1]!;
        final accept = base64.encode(
          (await Sha1().hash(
            ascii.encode('${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11'),
          )).bytes,
        );
        sock.add(
          ascii.encode(
            'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n',
          ),
        );
      });
    });
    final t = Stopwatch()..start();
    await expectLater(
      Channel.connect(
        relay: Uri.parse('ws://127.0.0.1:${srv.port}'),
        hostPub: key.pub,
        key: key,
        pingInterval: const Duration(milliseconds: 300),
      ),
      throwsA(isA<ChannelError>()),
    );
    expect(
      t.elapsed,
      lessThan(const Duration(seconds: 5)),
      reason: 'not the 15 s connect timeout',
    );
    await srv.close();
  });

  // last but the revoke: the folder's agent stays open, a second row
  test(
    'issue 750: a recent folder is listed, opens as an agent of the window, and is listed as a window',
    () async {
      final ch = await Channel.connect(
        relay: relay,
        hostPub: hostPub,
        key: key,
      );
      await ch.windows.first;
      final r = ch.recent.single;
      expect(r.root, later);
      expect(r.provider, AgentProvider.claude);
      final at = await ch.open(r);
      expect(at.port, port);
      final list = await ch.windows.firstWhere(
        (l) => l.any((w) => w.agent == at.agent),
      );
      expect(list.firstWhere((w) => w.agent == at.agent).root, later);
      expect(ch.recent, isEmpty);
      // anything but a recent folder is refused
      await expectLater(
        ch.open(HostRecent(root: root, provider: AgentProvider.codex, at: 0)),
        throwsA(isA<StreamClosed>().having((e) => e.code, 'code', 4900)),
      );
      await ch.close();
    },
  );

  test(
    'issue 949: one more agent opens on a listed folder beside the first, and closes',
    () async {
      final ch = await Channel.connect(
        relay: relay,
        hostPub: hostPub,
        key: key,
      );
      final first = (await ch.windows.first).firstWhere((w) => w.root == root);
      expect(has(ch.protocol, Feature.sideBySide), isTrue);
      final at = await ch.openBeside(first, null);
      expect((at.port, at.agent == first.agent), (port, false));
      final both = await ch.windows
          .firstWhere((l) => l.any((w) => w.agent == at.agent))
          .timeout(const Duration(seconds: 20));
      final made = both.firstWhere((w) => w.agent == at.agent);
      expect(made.key, '${first.key}:${at.agent}');
      await ch.closeAgent(made);
      final left = await ch.windows
          .firstWhere((l) => !l.any((w) => w.agent == at.agent))
          .timeout(const Duration(seconds: 20));
      expect(left.map((w) => w.agent), contains(first.agent));
      await expectLater(ch.closeAgent(made), throwsA(isA<StreamClosed>()));
      await ch.close();
    },
  );

  test('a revoked phone gets 4403', () async {
    final ch = await Channel.connect(relay: relay, hostPub: hostPub, key: key);
    host.send({'op': 'revoke', 'id': deviceId});
    await host.next('revoked');
    await ch.closed.timeout(const Duration(seconds: 10));
    await expectLater(
      Channel.connect(relay: relay, hostPub: hostPub, key: key),
      throwsA(
        isA<ChannelError>().having((e) => e.relayCode, 'relayCode', 4403),
      ),
    );
  });
}
