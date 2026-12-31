import 'dart:async';
import 'dart:io';

import 'package:nb_app/update/platform.dart';
import 'package:nb_app/update/releases.dart';

AppRelease releaseOf(int build) => (
  build: build,
  apk: Uri.parse('https://example.com/$build.apk'),
  size: 4,
  sha256: 'sum$build',
);

/// GitHub played by the test: [release] is the newest build.
class FakeReleases implements Releases {
  AppRelease? release;
  bool fails = false, breaks = false;
  var asked = 0, downloads = 0;

  /// Holds a download at half until completed.
  Completer<void>? half;

  @override
  Future<AppRelease?> newest() async {
    asked++;
    if (fails) throw const HttpException('403');
    return release;
  }

  @override
  Future<void> download(AppRelease r, File to, void Function(int) onGot) async {
    downloads++;
    to.writeAsBytesSync([1, 2]);
    onGot(2);
    await half?.future;
    if (breaks) throw const HttpException('gone');
    to.writeAsBytesSync([1, 2, 3, 4]);
    onGot(4);
  }
}

/// Android played by the test.
class FakeUpdatePlatform implements UpdatePlatform {
  FakeUpdatePlatform(this.path);
  final String path;
  bool may = true, damaged = false;
  var settings = 0;
  final installs = <(String, String)>[];

  @override
  Future<String> dir() async => path;

  @override
  Future<bool> allowed() async => may;

  @override
  Future<void> openSettings() async => settings++;

  @override
  Future<void> install(String path, String sha256) async {
    if (damaged) throw StateError('damaged');
    installs.add((path, sha256));
  }
}
