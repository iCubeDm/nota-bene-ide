import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/reachable.dart';

/// Every widget test runs on a phone's screen with the phone's font (the tests' own draws each letter as a square, twice
/// as wide), and fails when a control on it cannot be tapped.
Future<void> testExecutable(FutureOr<void> Function() testMain) async {
  await testMain();
  // plain tests, with no widgets
  if (BindingBase.debugBindingType() == null) return;
  final fonts =
      '${Platform.environment['FLUTTER_ROOT']}/bin/cache/artifacts/material_fonts';
  final roboto = FontLoader('Roboto');
  for (final weight in ['Regular', 'Medium', 'Bold']) {
    final bytes = File('$fonts/Roboto-$weight.ttf').readAsBytesSync();
    roboto.addFont(Future.value(ByteData.sublistView(bytes)));
  }
  await roboto.load();
  final binding = TestWidgetsFlutterBinding.instance;
  setUp(() {
    binding.platformDispatcher.implicitView!
      ..devicePixelRatio = 1
      ..physicalSize = const Size(360, 780);
  });
  watchControls(binding);
}
