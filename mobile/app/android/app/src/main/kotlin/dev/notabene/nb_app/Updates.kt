package dev.notabene.nb_app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import kotlin.concurrent.thread

// The app's own update (`nb/update`, lib/update/platform.dart): `dir` answers the folder downloads go to, `allowed`
// whether Android lets this app install packages, `settings` opens the switch for it, and `install {path, sha256}` hands a
// downloaded APK to Android's installer, which asks the person and refuses one signed with another key. A file whose
// sum differs is an error, `damaged`.
class Updates(private val activity: Activity) {
    fun configure(messenger: BinaryMessenger) {
        MethodChannel(messenger, "nb/update").setMethodCallHandler { call, result ->
            when (call.method) {
                "dir" -> result.success(File(activity.cacheDir, "update").also { it.mkdirs() }.path)
                "allowed" -> result.success(
                    Build.VERSION.SDK_INT < Build.VERSION_CODES.O || activity.packageManager.canRequestPackageInstalls(),
                )
                "settings" -> open(settings(), result)
                "install" -> {
                    val file = File(call.argument<String>("path") ?: "")
                    val sum = call.argument<String>("sha256")
                    thread {
                        val same = try {
                            sha256(file) == sum
                        } catch (_: IOException) {
                            false
                        }
                        activity.runOnUiThread {
                            if (same) open(installer(file), result) else result.error("damaged", null, null)
                        }
                    }
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun settings(): Intent {
        val app = Uri.parse("package:${activity.packageName}")
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, app)
        } else {
            Intent(Settings.ACTION_SECURITY_SETTINGS)
        }
    }

    // a task of its own: this app's goes away as it is replaced, and the installer then offers to open it again
    private fun installer(file: File): Intent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(
            FileProvider.getUriForFile(activity, "${activity.packageName}.pick", file),
            "application/vnd.android.package-archive",
        )
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)

    private fun open(intent: Intent, result: MethodChannel.Result) {
        try {
            activity.startActivity(intent)
            result.success(null)
        } catch (_: ActivityNotFoundException) {
            result.error("none", null, null)
        }
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { s ->
            val buffer = ByteArray(1 shl 16)
            while (true) {
                val n = s.read(buffer)
                if (n < 0) break
                md.update(buffer, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }
}
