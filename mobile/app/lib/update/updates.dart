// The app's own update: a newer build is looked for when the app opens or comes back to the screen, downloaded when the
// person asks and handed to Android's installer. A build without a number (a local one) has none.
import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';

import '../notify/visible.dart';
import 'platform.dart';
import 'releases.dart';

enum UpdateStep {
  /// Nothing newer is known.
  none,
  checking,

  /// Asked by hand: this build is the newest, or GitHub did not answer.
  current,
  unknown,

  /// [Updates.newer] is there to install; its download is on, done, or failed.
  available,
  downloading,
  ready,
  failed,
}

class Updates extends ChangeNotifier {
  Updates({
    required this.build,
    required AppVisible visible,
    Releases? releases,
    UpdatePlatform? platform,
    DateTime Function() clock = DateTime.now,
  }) : _visible = visible,
       _clock = clock,
       _releases = releases ?? GitHubReleases(),
       _platform = platform ?? ChannelUpdate() {
    _visible.addListener(_seen);
    if (_visible.visible) unawaited(check());
  }

  /// This build's number.
  final int build;
  final AppVisible _visible;
  final Releases _releases;
  final UpdatePlatform _platform;
  final DateTime Function() _clock;

  /// GitHub is asked by itself at most this often.
  static const every = Duration(hours: 1);

  UpdateStep _step = UpdateStep.none;
  UpdateStep get step => _step;

  AppRelease? _newer;

  /// The newer build's number; null while none is known.
  int? get newer => _newer?.build;

  /// How much of it is downloaded, 0 to 1.
  double get progress => _progress;
  double _progress = 0;

  DateTime? _asked;

  /// Android's switch was opened for the install: it goes on once the person is back.
  bool _permitting = false;
  bool _disposed = false;

  void _set(UpdateStep s) {
    _step = s;
    if (!_disposed) notifyListeners();
  }

  void _seen() {
    if (!_visible.visible) return;
    if (_permitting) {
      _permitting = false;
      unawaited(_resume());
    }
    final asked = _asked;
    if (asked == null || _clock().difference(asked) >= every) {
      unawaited(check());
    }
  }

  /// Looks for a newer build; [byHand]: says also that there is none, or that it could not tell.
  Future<void> check({bool byHand = false}) async {
    if (_step == UpdateStep.checking || _step == UpdateStep.downloading) return;
    final before = _step;
    _asked = _clock();
    if (byHand) _set(UpdateStep.checking);
    AppRelease? found;
    try {
      found = await _releases.newest();
    } on Object {
      if (byHand) _set(newer == null ? UpdateStep.unknown : before);
      return;
    }
    // the person asked for the download meanwhile
    if (_step == UpdateStep.downloading) return;
    if (found == null || found.build <= build) {
      if (byHand) _set(UpdateStep.current);
    } else if (found.build != newer) {
      _newer = found;
      _set(UpdateStep.available);
    } else if (byHand) {
      _set(before);
    }
  }

  /// Downloads the newer build, unless it is here already, and opens Android's installer on it.
  Future<void> update() async {
    final r = _newer;
    if (r == null || _step == UpdateStep.downloading) return;
    _progress = 0;
    _set(UpdateStep.downloading);
    try {
      final dir = Directory(await _platform.dir());
      final apk = File('${dir.path}/${r.build}.apk');
      if (!await apk.exists()) {
        await for (final old in dir.list()) {
          await old.delete(recursive: true);
        }
        final part = File('${apk.path}.part');
        await _releases.download(r, part, (got) {
          final p = r.size > 0 ? (got / r.size).clamp(0.0, 1.0) : 0.0;
          // a step of a hundredth at a time: a chunk is a few kilobytes
          if (p - _progress < 0.01 && p < 1) return;
          _progress = p;
          if (!_disposed) notifyListeners();
        });
        await part.rename(apk.path);
      }
      _set(UpdateStep.ready);
      if (await _platform.allowed()) {
        await _install(r, apk);
      } else {
        _permitting = true;
        await _platform.openSettings();
      }
    } on Object {
      _permitting = false;
      _set(UpdateStep.failed);
    }
  }

  Future<void> _install(AppRelease r, File apk) async {
    try {
      await _platform.install(apk.path, r.sha256);
    } on Object {
      // damaged, or no installer: the next try starts over
      if (await apk.exists()) await apk.delete();
      rethrow;
    }
  }

  Future<void> _resume() async {
    try {
      if (await _platform.allowed()) await update();
    } on Object {
      // the button is still there
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _visible.removeListener(_seen);
    super.dispose();
  }
}
