package com.noorulislam.onenewshub;

import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.Locale;

/**
 * Receives a PDF or EPUB handed to the app by Android's "Open with" chooser
 * (an ACTION_VIEW intent) and copies it into the app cache so the web layer can
 * read it through a Capacitor file URL.
 */
@CapacitorPlugin(name = "IncomingPdf")
public class IncomingPdfPlugin extends Plugin {

    private static final String CACHE_FOLDER = "incoming-pdf";
    private static final String EVENT_NAME = "incomingPdf";
    // On a cold start no JS listener exists when the intent arrives, so the handoff is
    // parked here and picked up by getPendingDocument() before the web UI renders.
    private static JSObject pendingDocument;

    @PluginMethod
    public void getPendingDocument(PluginCall call) {
        JSObject pending;
        synchronized (IncomingPdfPlugin.class) {
            pending = pendingDocument;
            pendingDocument = null;
        }
        call.resolve(pending != null ? pending : new JSObject());
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;
        Uri uri = intent.getData();
        if (uri == null) return;
        String name = displayName(uri, intent.getType());
        String format = documentFormat(intent.getType(), name);
        if (format == null) return;
        JSObject document = copyIntoCache(uri, name, format);
        if (document == null) return;
        if (hasListeners(EVENT_NAME)) {
            notifyListeners(EVENT_NAME, document);
        } else {
            synchronized (IncomingPdfPlugin.class) {
                pendingDocument = document;
            }
        }
    }

    private static String documentFormat(String mimeType, String name) {
        String lowerName = name == null ? "" : name.toLowerCase(Locale.ROOT);
        String lowerMime = mimeType == null ? "" : mimeType.toLowerCase(Locale.ROOT);
        if (lowerName.endsWith(".epub") || lowerMime.contains("epub")) return "epub";
        if (lowerName.endsWith(".pdf") || lowerMime.contains("pdf")) return "pdf";
        return null;
    }

    private JSObject copyIntoCache(Uri uri, String name, String format) {
        try {
            File folder = new File(getContext().getCacheDir(), CACHE_FOLDER);
            if (!folder.exists() && !folder.mkdirs()) return null;
            // Only the most recent hand-off is kept, so the cache cannot grow without bound.
            File[] stale = folder.listFiles();
            if (stale != null) for (File file : stale) file.delete();

            InputStream input = getContext().getContentResolver().openInputStream(uri);
            if (input == null) return null;

            File target = new File(folder, System.currentTimeMillis() + "-" + safeName(name, format));
            try (InputStream source = input; OutputStream output = new FileOutputStream(target)) {
                byte[] buffer = new byte[8192];
                int read;
                while ((read = source.read(buffer)) != -1) output.write(buffer, 0, read);
            }

            JSObject result = new JSObject();
            result.put("name", name);
            result.put("path", target.getAbsolutePath());
            result.put("format", format);
            return result;
        } catch (Exception error) {
            return null;
        }
    }

    private String displayName(Uri uri, String mimeType) {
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
        if (name == null || name.trim().isEmpty()) {
            name = "Shared document." + ("epub".equals(documentFormat(mimeType, null)) ? "epub" : "pdf");
        }
        return name;
    }

    private static String safeName(String name, String format) {
        String cleaned = name.replaceAll("[^A-Za-z0-9._-]", "_");
        String suffix = "." + format;
        if (!cleaned.toLowerCase(Locale.ROOT).endsWith(suffix)) cleaned += suffix;
        return cleaned;
    }
}
