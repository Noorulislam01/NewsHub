package com.noorulislam.onenewshub;

import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Receives a PDF handed to the app by Android's "Open with" chooser
 * (an ACTION_VIEW intent carrying an application/pdf payload) and copies it
 * into the app cache so the web layer can read it through a Capacitor file URL.
 */
@CapacitorPlugin(name = "IncomingPdf")
public class IncomingPdfPlugin extends Plugin {

    private static final String CACHE_FOLDER = "incoming-pdf";

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri uri = intent.getData();
        if (uri == null) return;
        JSObject pdf = copyIntoCache(uri);
        if (pdf != null) {
            // Retained, so a listener that registers after a cold start still receives it.
            notifyListeners("incomingPdf", pdf, true);
        }
    }

    private JSObject copyIntoCache(Uri uri) {
        try {
            File folder = new File(getContext().getCacheDir(), CACHE_FOLDER);
            if (!folder.exists() && !folder.mkdirs()) return null;
            // Only the most recent hand-off is kept, so the cache cannot grow without bound.
            File[] stale = folder.listFiles();
            if (stale != null) for (File file : stale) file.delete();

            InputStream input = getContext().getContentResolver().openInputStream(uri);
            if (input == null) return null;

            File target = new File(folder, System.currentTimeMillis() + "-" + safeName(uri));
            try (InputStream source = input; OutputStream output = new FileOutputStream(target)) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = source.read(buffer)) != -1) output.write(buffer, 0, read);
            }

            JSObject result = new JSObject();
            result.put("name", displayName(uri));
            result.put("path", target.getAbsolutePath());
            return result;
        } catch (Exception error) {
            return null;
        }
    }

    private String displayName(Uri uri) {
        String name = null;
        if ("content".equals(uri.getScheme())) {
            try (Cursor cursor = getContext().getContentResolver().query(uri, null, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    if (column >= 0) name = cursor.getString(column);
                }
            } catch (Exception ignored) {
                // Fall back to the path segment below.
            }
        }
        if (name == null) {
            String segment = uri.getLastPathSegment();
            if (segment != null) name = segment.substring(segment.lastIndexOf('/') + 1);
        }
        if (name == null || name.trim().isEmpty()) name = "Shared document.pdf";
        return name;
    }

    private String safeName(Uri uri) {
        String name = displayName(uri).replaceAll("[^A-Za-z0-9._-]", "_");
        return name.toLowerCase().endsWith(".pdf") ? name : name + ".pdf";
    }
}
