import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/composer.dart';
import 'package:nb_app/media/attach.dart';
import 'package:nb_app/media/gallery.dart';
import 'package:nb_app/media/intake.dart';
import 'package:nb_app/media/picker.dart';
import 'package:nb_app/theme.dart';

import 'support/rig.dart';

void main() {
  late Rig r;
  var n = 0;
  Completer<void>? hold;
  Object? pickError;
  List<Map<String, Object?>> picked = [];

  // the picked files, in memory: path -> bytes; the ones deleted after their use
  final files = <String, Uint8List>{};
  final deleted = <String>[];

  Map<String, Object?> item(
    String name, [
    String mime = 'image/png',
    List<int> bytes = const [1, 2, 3],
  ]) {
    files['/cache/pick/$name'] = Uint8List.fromList(bytes);
    return {'path': '/cache/pick/$name', 'mime': mime, 'name': name};
  }

  setUp(() {
    r = Rig();
    n = 0;
    hold = null;
    pickError = null;
    files.clear();
    deleted.clear();
    readPickedFile = (path) async => files[path]!;
    deletePickedFile = (path) async => deleted.add(path);
    picked = [item('a.png'), item('b.png')];
    prepareFor = (bytes, mime) async {
      if (!imageTypes.contains(mime)) throw UnsupportedImage(mime);
      return Prepared(bytes, mime);
    };
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(pickChannel, (call) async {
          final e = pickError;
          if (e != null) throw e;
          return picked;
        });
  });
  tearDown(() {
    prepareFor = prepareImage;
    gallerySource = ChannelGallery();
    readPickedFile = defaultReadPickedFile;
    deletePickedFile = defaultDeletePickedFile;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(pickChannel, null);
    r.dispose();
  });

  Future<void> open(WidgetTester t) async {
    await r.open(t);
    r.ch.onHttp = (port, method, path) async {
      await hold?.future;
      final id = (n++).toRadixString(16).padLeft(64, '0');
      return (
        status: 200,
        headers: const <String, String>{},
        body: Uint8List.fromList(
          utf8.encode(jsonEncode({'id': id, 'mediaType': 'image/png'})),
        ),
      );
    };
  }

  Future<void> attach(
    WidgetTester t,
    String source, {
    bool settle = true,
  }) async {
    await t.tap(find.byTooltip('Attach an image'));
    await t.pumpAndSettle();
    await t.tap(find.text(source));
    // a spinner never settles
    settle
        ? await t.pumpAndSettle()
        : await t.pump(const Duration(milliseconds: 100));
  }

  final thumbs = find.byKey(const ValueKey('thumb'));
  IconButton send(WidgetTester t) =>
      t.widget<IconButton>(find.byKey(const ValueKey('send')));

  testWidgets('the paperclip offers camera, gallery and file', (t) async {
    await open(t);
    await t.tap(find.byTooltip('Attach an image'));
    await t.pumpAndSettle();
    expect(find.text('Camera'), findsOneWidget);
    expect(find.text('Gallery'), findsOneWidget);
    expect(find.text('File'), findsOneWidget);
  });

  testWidgets('two picked images show two thumbnails and upload', (t) async {
    await open(t);
    await attach(t, 'Gallery');
    expect(thumbs, findsNWidgets(2));
    expect(r.ch.calls.map((c) => '${c.method} ${c.path}'), [
      'POST /attach',
      'POST /attach',
    ]);
  });

  testWidgets('items chosen in the grid go through the same attach flow', (
    t,
  ) async {
    final fake = _Grid([item('g1.png'), item('g2.png')]);
    gallerySource = fake;
    await open(t);
    await t.tap(find.byTooltip('Attach an image'));
    await t.pumpAndSettle();
    await t.tap(find.byKey(const ValueKey('media-9')));
    await t.tap(find.byKey(const ValueKey('media-8')));
    await t.pump();
    await t.tap(find.text('Send'));
    await t.pumpAndSettle();
    expect([for (final i in fake.taken.single) i.id], [9, 8]);
    expect(thumbs, findsNWidgets(2));
    expect(r.ch.calls.map((c) => '${c.method} ${c.path}'), [
      'POST /attach',
      'POST /attach',
    ]);
    expect(deleted, ['/cache/pick/g1.png', '/cache/pick/g2.png']);
  });

  testWidgets('an item the phone could not read is named, the others attach', (
    t,
  ) async {
    gallerySource = _Grid([
      item('g1.png'),
      {'unreadable': 'broken.png'},
    ]);
    await open(t);
    await t.tap(find.byTooltip('Attach an image'));
    await t.pumpAndSettle();
    await t.tap(find.byKey(const ValueKey('media-9')));
    await t.tap(find.byKey(const ValueKey('media-8')));
    await t.pump();
    await t.tap(find.text('Send'));
    await t.pumpAndSettle();
    expect(thumbs, findsOneWidget);
    expect(find.text('Could not read: broken.png'), findsOneWidget);
  });

  testWidgets('remove drops one', (t) async {
    await open(t);
    await attach(t, 'Gallery');
    await t.tap(find.byTooltip('Remove').first);
    await t.pumpAndSettle();
    expect(thumbs, findsOneWidget);
  });

  testWidgets('images without text are sent, labelled by position', (t) async {
    await open(t);
    await attach(t, 'Gallery');
    expect(send(t).onPressed, isNotNull);
    await t.tap(find.byKey(const ValueKey('send')));
    await t.pumpAndSettle();
    final m = r.sent.single;
    expect(m['text'], '');
    final images = (m['images'] as List).cast<Map>();
    expect(images.map((i) => i['id']), ['0' * 64, '0' * 63 + '1']);
    expect(images.map((i) => i['label']), ['[image 1]', '[image 2]']);
    expect(thumbs, findsNothing);
  });

  testWidgets('a refused send gives both images back', (t) async {
    await open(t);
    await attach(t, 'Gallery');
    await t.enter('look');
    await t.tap(find.byKey(const ValueKey('send')));
    await t.pumpAndSettle();
    expect(thumbs, findsNothing);
    r.event({
      'kind': 'send-refused',
      'id': r.sent.single['id'],
      'reason': 'busy',
    });
    await t.pumpAndSettle();
    expect(thumbs, findsNWidgets(2));
    expect(find.text('look'), findsOneWidget);
  });

  testWidgets('a refused send of images alone gives them back', (t) async {
    await open(t);
    await attach(t, 'Gallery');
    await t.tap(find.byKey(const ValueKey('send')));
    await t.pumpAndSettle();
    expect(thumbs, findsNothing);
    r.event({
      'kind': 'send-refused',
      'id': r.sent.single['id'],
      'reason': 'busy',
    });
    // no text came back to rebuild the composer: the images alone must
    await t.pump();
    await t.pump();
    expect(thumbs, findsNWidgets(2));
  });

  testWidgets('images are prepared one at a time', (t) async {
    await open(t);
    picked = [item('a.png'), item('b.png'), item('c.png')];
    var running = 0, most = 0, calls = 0;
    prepareFor = (bytes, mime) async {
      calls++;
      most = most < ++running ? running : most;
      await Future<void>.delayed(const Duration(milliseconds: 10));
      running--;
      return Prepared(bytes, mime);
    };
    await attach(t, 'Gallery');
    expect(calls, 3);
    expect(most, 1);
    expect(thumbs, findsNWidgets(3));
  });

  testWidgets(
    'the type is read from the bytes, the provider\'s is a fallback',
    (t) async {
      await open(t);
      const jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 0x10];
      picked = [
        item('a.jpg', 'application/octet-stream', jpeg),
        item('b.png', 'image/png', jpeg), // a png label on a jpeg
        item('c', 'image/webp', [1, 2, 3]), // nothing to read: the label stays
      ];
      final seen = <String>[];
      prepareFor = (bytes, mime) async {
        seen.add(mime);
        return Prepared(bytes, mime);
      };
      await attach(t, 'Gallery');
      expect(seen, ['image/jpeg', 'image/jpeg', 'image/webp']);
      expect(thumbs, findsNWidgets(3));
    },
  );

  testWidgets('the draft keeps the prepared bytes and the file is deleted', (
    t,
  ) async {
    await open(t);
    picked = [item('a.png')];
    prepareFor = (bytes, mime) async =>
        Prepared(Uint8List.fromList([9, 9]), mime);
    await attach(t, 'Gallery');
    final shown =
        (t.widget<Image>(find.byType(Image)).image as ResizeImage).imageProvider
            as MemoryImage;
    expect(shown.bytes, [9, 9]);
    expect(deleted, ['/cache/pick/a.png']);
  });

  testWidgets('an unsupported file is deleted too', (t) async {
    await open(t);
    picked = [item('a.heic', 'image/heic')];
    await attach(t, 'File');
    expect(deleted, ['/cache/pick/a.heic']);
  });

  testWidgets('a send the tab cannot make keeps the images', (t) async {
    await open(t);
    await attach(t, 'Gallery');
    r.ch.drop();
    await t.pumpAndSettle();
    expect(thumbs, findsNWidgets(2));
  });

  testWidgets('send waits for a pending upload', (t) async {
    await open(t);
    hold = Completer<void>();
    await attach(t, 'Gallery', settle: false);
    expect(send(t).onPressed, isNull);
    expect(find.byType(CircularProgressIndicator), findsWidgets);
    hold!.complete();
    await t.pumpAndSettle();
    expect(send(t).onPressed, isNotNull);
  });

  testWidgets('a failed upload is marked and blocks send until removed', (
    t,
  ) async {
    await open(t);
    r.ch.onHttp = (port, method, path) async =>
        (status: 500, headers: const <String, String>{}, body: Uint8List(0));
    picked = [item('a.png')];
    await attach(t, 'File');
    expect(find.byKey(const ValueKey('thumb-failed')), findsOneWidget);
    expect(find.text('The image could not be uploaded.'), findsOneWidget);
    await t.enter('words');
    expect(send(t).onPressed, isNull);
    await t.tap(find.byTooltip('Remove'));
    await t.pumpAndSettle();
    expect(send(t).onPressed, isNotNull);
  });

  testWidgets('an unsupported type is refused with a message', (t) async {
    await open(t);
    picked = [item('a.heic', 'image/heic')];
    await attach(t, 'File');
    expect(thumbs, findsNothing);
    expect(
      find.text('Only png, jpeg, gif and webp images can be attached.'),
      findsOneWidget,
    );
  });

  testWidgets('an image removed while it uploads is not reported failed', (
    t,
  ) async {
    await open(t);
    hold = Completer<void>();
    r.ch.onHttp = (port, method, path) async {
      await hold!.future;
      return (
        status: 500,
        headers: const <String, String>{},
        body: Uint8List(0),
      );
    };
    picked = [item('a.png')];
    await attach(t, 'File', settle: false);
    await t.tap(find.byTooltip('Remove'));
    await t.pump();
    hold!.complete();
    await t.pumpAndSettle();
    expect(thumbs, findsNothing);
    expect(find.text('The image could not be uploaded.'), findsNothing);
  });

  testWidgets('a thumbnail\'s remove cross is not cut off', (t) async {
    await open(t);
    picked = [item('a.png')];
    await attach(t, 'Gallery');
    final cross = find.byTooltip('Remove');
    final tile = find.ancestor(of: cross, matching: find.byType(Stack)).first;
    final list = find.ancestor(of: cross, matching: find.byType(ListView));
    expect(t.widget<Stack>(tile).clipBehavior, Clip.none);
    expect(t.getRect(cross).top, greaterThanOrEqualTo(t.getRect(list).top));
  });

  testWidgets('a picker error is told, by its code', (t) async {
    await open(t);
    pickError = PlatformException(code: 'denied');
    await attach(t, 'Camera');
    expect(thumbs, findsNothing);
    expect(find.byType(SnackBar), findsOneWidget);
    expect(find.textContaining('camera'), findsWidgets);
  });

  testWidgets('a skipped image is named as too large', (t) async {
    await open(t);
    picked = [
      {'skipped': 'huge.jpg'},
    ];
    await attach(t, 'Gallery');
    expect(find.textContaining('huge.jpg'), findsOneWidget);
  });

  testWidgets('the paperclip is off while the tab is not open', (t) async {
    await open(t);
    r.ch.drop();
    await t.pumpAndSettle();
    expect(
      t.widget<IconButton>(find.byKey(const ValueKey('attach'))).onPressed,
      isNull,
    );
    expect(find.byType(Composer), findsOneWidget);
  });

  group('the floating paperclip', () {
    final floating = find.byKey(const ValueKey('attach-floating'));
    final inRow = find.byKey(const ValueKey('attach'));

    testWidgets('an empty field has the paperclip in the row only', (t) async {
      await open(t);
      expect(inRow, findsOneWidget);
      expect(floating, findsNothing);
    });

    testWidgets('typed text floats it, 12 above Send, and it opens the flow', (
      t,
    ) async {
      await open(t);
      final before = t.getSize(find.byKey(const ValueKey('composer')));
      await t.enter('hello');
      await t.pumpAndSettle();
      expect(inRow, findsNothing);
      expect(floating, findsOneWidget);
      expect(t.getSize(floating), const Size(44, 44));
      expect(t.getSize(find.byKey(const ValueKey('composer'))), before);
      final send = find.byKey(const ValueKey('send'));
      expect(t.getTopLeft(send).dy - t.getBottomLeft(floating).dy, 12);
      expect(t.getCenter(floating).dx, t.getCenter(send).dx);
      final c = Theme.of(t.element(floating)).extension<NbColors>()!;
      final style = t.widget<IconButton>(floating).style!;
      expect(style.backgroundColor!.resolve({}), c.muted);
      expect(style.foregroundColor!.resolve({}), c.foreground);
      expect(find.byTooltip('Attach an image'), findsOneWidget);
      await attach(t, 'Gallery');
      expect(thumbs, findsNWidgets(2));
      // the text is kept
      expect(find.text('hello'), findsOneWidget);
    });

    testWidgets('it goes back into the row when the text is cleared', (
      t,
    ) async {
      await open(t);
      await t.enter('hello');
      await t.pumpAndSettle();
      await t.enter('');
      await t.pumpAndSettle();
      expect(floating, findsNothing);
      expect(inRow, findsOneWidget);
    });

    testWidgets('typed text while busy: it floats left of Stop, 8 apart', (
      t,
    ) async {
      await r.open(
        t,
        events: [
          {'kind': 'user', 'id': 'u1', 'text': 'go', 'ts': 1},
        ],
      );
      await t.enter('hello');
      await t.pumpAndSettle();
      final stop = find.byKey(const ValueKey('stop'));
      expect(stop, findsOneWidget);
      expect(floating, findsOneWidget);
      expect(t.getTopLeft(stop).dx - t.getTopRight(floating).dx, 8);
      expect(t.getTopLeft(stop).dy, t.getTopLeft(floating).dy);
      expect(t.getSize(stop), const Size(44, 44));
      expect(
        t.getCenter(stop).dx,
        t.getCenter(find.byKey(const ValueKey('send'))).dx,
      );
      await t.tap(stop);
      await t.pump();
      expect(r.sent.last, {'type': 'interrupt'});
    });

    testWidgets('it is off while the tab is not open', (t) async {
      await open(t);
      await t.enter('hello');
      r.ch.drop();
      await t.pumpAndSettle();
      expect(floating, findsOneWidget);
      expect(t.widget<IconButton>(floating).onPressed, isNull);
    });
  });

  testWidgets('⇤ and ⇥ float above the composer, clear of the thumbnails '
      '(issue 738)', (t) async {
    await open(t);
    await attach(t, 'Gallery');
    expect(thumbs, findsNWidgets(2));
    final indent = find.byKey(const ValueKey('nest-in'));
    await t.enter('- a\nb');
    expect(indent, findsNothing);
    final composer = t.getRect(find.byKey(const ValueKey('composer')));
    await t.enter('- a\n- b');
    expect(indent, findsOneWidget);
    expect(t.getRect(find.byKey(const ValueKey('composer'))), composer);
    for (final b in [indent, find.byKey(const ValueKey('nest-out'))]) {
      expect(t.getRect(b).bottom, lessThanOrEqualTo(composer.top));
      expect(t.getRect(b).overlaps(t.getRect(thumbs.first)), isFalse);
    }
    await t.tap(indent);
    await t.pump();
    expect(
      t.widget<TextField>(find.byType(TextField)).controller!.text,
      '- a\n  - b',
    );
    await t.enter('- a\n- b\nplain');
    expect(indent, findsNothing);
  });
}

/// A gallery of two photos whose chosen items come back as [files].
class _Grid implements GallerySource {
  _Grid(this.files);
  final List<Map<String, Object?>> files;
  final taken = <List<GalleryItem>>[];

  @override
  Future<GalleryAccess> access({
    bool ask = false,
    bool settings = false,
  }) async => GalleryAccess.full;

  @override
  Future<List<GalleryItem>> page(GalleryItem? after, int limit) async =>
      after != null
      ? const []
      : const [GalleryItem(id: 9, added: 9), GalleryItem(id: 8, added: 8)];

  @override
  void cancel(GalleryItem item, int px) {}

  @override
  Future<Uint8List?> thumbnail(GalleryItem item, int px) async => null;

  @override
  Future<Picked> take(List<GalleryItem> items) async {
    taken.add(items);
    return parsePicked(files);
  }
}
