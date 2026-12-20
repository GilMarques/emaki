package com.openviewer.screenshotwatch;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.ContentObserver;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;

/**
 * Finds Android screenshots and keeps a copy inside the app.
 *
 * There is no system broadcast for "the user took a screenshot", so this
 * plugin does the two things gallery apps do:
 *  - while the process is alive, a {@link ContentObserver} on
 *    {@link MediaStore.Images.Media} sees the new row the system inserts;
 *  - {@code sweep} enumerates shots added after a timestamp, so nothing taken
 *    while the app was backgrounded is missed.
 *
 * The bytes are copied natively (no base64 through the bridge) and a small
 * thumbnail is rendered, so listing a gallery of 4K shots never decodes full
 * pages in the WebView.
 *
 * MediaStore holds screenshots from every app, so the plugin also records
 * when Emaki is in the foreground (start/stop spans, persisted for recent
 * sessions) and exposes them via {@code getForegroundSpans}. The JS shelf uses
 * those windows to keep only screenshots taken while Emaki was open.
 */
@CapacitorPlugin(
        name = "ScreenshotWatch",
        permissions = {
                @Permission(strings = { Manifest.permission.READ_MEDIA_IMAGES }, alias = "images"),
                @Permission(strings = { Manifest.permission.READ_EXTERNAL_STORAGE }, alias = "storage")
        }
)
public class ScreenshotWatchPlugin extends Plugin {

    private static final String TAG = "ScreenshotWatch";
    /** Private app storage, next to downloads: filesDir/emaki/screenshots. */
    private static final String RELATIVE_DIR = "emaki/screenshots";
    private static final String THUMB_DIR = "thumbs";
    private static final int THUMB_WIDTH = 360;
    /** Safety cap for one sweep; a normal resume returns a handful. */
    private static final int SWEEP_LIMIT = 500;
    /** Feed overlap: MediaStore's DATE_ADDED is whole seconds. */
    private static final long SWEEP_OVERLAP_SECONDS = 15;

    /** Persisted foreground spans, enough to match a sweep after a restart. */
    private static final String PREFS_NAME = "emaki_screenshot_watch";
    private static final String KEY_SPANS = "foreground_spans";
    private static final long SPAN_MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000;
    private static final String SPAN_SEPARATOR = ";";
    private static final String FIELD_SEPARATOR = ":";

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private ContentObserver observer;
    private final List<long[]> foregroundSpans = new ArrayList<>();
    private boolean foregroundSpansLoaded = false;
    private boolean foreground = false;
    private long foregroundStart = 0L;

    // ──────────────────────── Foreground windows ──────────────────────

    @Override
    protected void handleOnStart() {
        super.handleOnStart();
        synchronized (this) {
            ensureSpansLoadedLocked();
            if (!foreground) {
                foreground = true;
                foregroundStart = System.currentTimeMillis();
            }
        }
    }

    @Override
    protected void handleOnStop() {
        super.handleOnStop();
        synchronized (this) {
            ensureSpansLoadedLocked();
            if (!foreground || foregroundStart <= 0L) {
                foreground = false;
                foregroundStart = 0L;
                return;
            }
            long end = System.currentTimeMillis();
            if (end >= foregroundStart) {
                foregroundSpans.add(new long[] { foregroundStart, end });
            }
            foreground = false;
            foregroundStart = 0L;
            pruneSpansLocked(end - SPAN_MAX_AGE_MS);
            persistSpansLocked();
        }
    }

    /**
     * Foreground spans in epoch millis. A span still open ends at "now" so a
     * capture that just happened already sits inside it.
     */
    @PluginMethod
    public void getForegroundSpans(PluginCall call) {
        JSArray list = new JSArray();
        synchronized (this) {
            ensureSpansLoadedLocked();
            long now = System.currentTimeMillis();
            for (long[] span : foregroundSpans) {
                list.put(spanObject(span[0], span[1]));
            }
            if (foreground && foregroundStart > 0L) {
                list.put(spanObject(foregroundStart, Math.max(now, foregroundStart)));
            }
        }
        JSObject ret = new JSObject();
        ret.put("spans", list);
        call.resolve(ret);
    }

    private static JSObject spanObject(long start, long end) {
        JSObject span = new JSObject();
        span.put("start", start);
        span.put("end", end);
        return span;
    }

    private void ensureSpansLoadedLocked() {
        if (foregroundSpansLoaded) return;
        foregroundSpansLoaded = true;
        String raw = prefs().getString(KEY_SPANS, "");
        if (raw == null || raw.isEmpty()) return;
        long cutoff = System.currentTimeMillis() - SPAN_MAX_AGE_MS;
        for (String part : raw.split(SPAN_SEPARATOR)) {
            String[] fields = part.split(FIELD_SEPARATOR);
            if (fields.length != 2) continue;
            try {
                long start = Long.parseLong(fields[0]);
                long end = Long.parseLong(fields[1]);
                if (start > 0L && end >= start && end >= cutoff) {
                    foregroundSpans.add(new long[] { start, end });
                }
            } catch (NumberFormatException ignored) {
                // A corrupt entry only loses that window.
            }
        }
    }

    private void persistSpansLocked() {
        StringBuilder raw = new StringBuilder();
        for (long[] span : foregroundSpans) {
            if (raw.length() > 0) raw.append(SPAN_SEPARATOR);
            raw.append(span[0]).append(FIELD_SEPARATOR).append(span[1]);
        }
        prefs().edit().putString(KEY_SPANS, raw.toString()).apply();
    }

    private void pruneSpansLocked(long cutoff) {
        Iterator<long[]> iterator = foregroundSpans.iterator();
        while (iterator.hasNext()) {
            if (iterator.next()[1] < cutoff) iterator.remove();
        }
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    // ─────────────────────────── Permissions ───────────────────────────

    @PluginMethod
    public void checkAccess(PluginCall call) {
        call.resolve(accessResult());
    }

    @PluginMethod
    public void requestAccess(PluginCall call) {
        if (hasAccess()) {
            call.resolve(accessResult());
            return;
        }
        requestPermissionForAlias(permissionAlias(), call, "accessResult");
    }

    @PermissionCallback
    private void accessResult(PluginCall call) {
        call.resolve(accessResult());
    }

    private JSObject accessResult() {
        boolean granted = hasAccess();
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        // Android 14 lets the user share "some photos" instead of all. That
        // grant is useless here: a screenshot is not in the selection, so it
        // is not visible. Report it so the app can ask for all photos.
        ret.put("partial", !granted && hasPartialAccess());
        ret.put("sdkInt", Build.VERSION.SDK_INT);
        return ret;
    }

    private boolean hasPartialAccess() {
        if (Build.VERSION.SDK_INT < 34) return false;
        return getContext().checkSelfPermission(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)
                == PackageManager.PERMISSION_GRANTED;
    }

    private static String permissionAlias() {
        return Build.VERSION.SDK_INT >= 33 ? "images" : "storage";
    }

    private static String permissionString() {
        return Build.VERSION.SDK_INT >= 33
                ? Manifest.permission.READ_MEDIA_IMAGES
                : Manifest.permission.READ_EXTERNAL_STORAGE;
    }

    private boolean hasAccess() {
        return getContext().checkSelfPermission(permissionString()) == PackageManager.PERMISSION_GRANTED;
    }

    /** Send the user to the app's system settings (for a hard denial). */
    @PluginMethod
    public void openSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
        intent.setData(Uri.parse("package:" + getContext().getPackageName()));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }

    // ───────────────────────────── Observer ────────────────────────────

    @PluginMethod
    public void start(PluginCall call) {
        if (!hasAccess()) {
            call.reject("permission_denied", "Photo access has not been granted");
            return;
        }
        if (observer != null) {
            call.resolve();
            return;
        }
        try {
            observer = new ContentObserver(mainHandler) {
                @Override
                public void onChange(boolean selfChange, Uri uri) {
                    handleMediaUri(uri);
                }
            };
            getContext()
                    .getContentResolver()
                    .registerContentObserver(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true, observer);
            Log.i(TAG, "content observer registered");
            call.resolve();
        } catch (Exception e) {
            observer = null;
            Log.e(TAG, "could not register the observer", e);
            call.reject("observer_failed", e.getMessage(), e);
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        unregisterObserver();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        unregisterObserver();
        super.handleOnDestroy();
    }

    private void unregisterObserver() {
        if (observer == null) return;
        try {
            getContext().getContentResolver().unregisterContentObserver(observer);
        } catch (Exception ignored) {
            // already gone
        }
        observer = null;
    }

    /** The observer reports a row URI; describe it and forward it if it's a shot. */
    private void handleMediaUri(Uri uri) {
        if (uri == null) return;
        String last = uri.getLastPathSegment();
        if (last == null) return;
        long id;
        try {
            id = Long.parseLong(last);
        } catch (NumberFormatException e) {
            return;
        }
        try (Cursor cursor = getContext()
                .getContentResolver()
                .query(
                        itemUri(id),
                        projection(),
                        MediaStore.Images.Media._ID + " = ?",
                        new String[] { String.valueOf(id) },
                        null)) {
            if (cursor == null || !cursor.moveToFirst()) return;
            JSObject item = readRow(cursor);
            if (item == null) return;
            Log.i(TAG, "screenshot taken: " + item.getString("name"));
            notifyListeners("screenshot", item);
        } catch (Exception e) {
            // A disappearing row (user deleted the shot) is not an error.
            Log.w(TAG, "observer query failed: " + e.getMessage());
        }
    }

    // ────────────────────────────── Sweep ──────────────────────────────

    /**
     * Screenshots added at or after {@code since} (epoch millis). Sweeps run
     * off the main thread: the gallery query and a few rows are enough to
     * jank a page turn otherwise.
     */
    @PluginMethod
    public void sweep(PluginCall call) {
        if (!hasAccess()) {
            call.reject("permission_denied", "Photo access has not been granted");
            return;
        }
        final long since = call.getLong("since", 0L);
        getBridge().execute(() -> {
            long sinceSeconds = since > 0
                    ? Math.max(0, since / 1000L - SWEEP_OVERLAP_SECONDS)
                    : 0;
            String selection = MediaStore.Images.Media.DATE_ADDED + " >= ?";
            String[] args = { String.valueOf(sinceSeconds) };
            String order = MediaStore.Images.Media.DATE_ADDED + " ASC";
            JSArray items = new JSArray();
            try (Cursor cursor = getContext()
                    .getContentResolver()
                    .query(
                            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                            projection(),
                            selection,
                            args,
                            order)) {
                if (cursor != null) {
                    while (cursor.moveToNext() && items.length() < SWEEP_LIMIT) {
                        JSObject item = readRow(cursor);
                        if (item != null) items.put(item);
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "sweep failed", e);
                call.reject("sweep_failed", e.getMessage(), e);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("items", items);
            call.resolve(ret);
        });
    }

    // ──────────────────────────── Keeping it ──────────────────────────

    /** Copy a gallery screenshot into app storage and render a thumbnail. */
    @PluginMethod
    public void copyToApp(PluginCall call) {
        final String uriString = call.getString("uri");
        final long mediaId = longValue(call, "mediaId", 0L);
        final String name = call.getString("name", "Screenshot");
        final String mime = call.getString("mime", "");
        final long takenAt = longValue(call, "takenAt", System.currentTimeMillis());
        if (uriString == null || uriString.isEmpty()) {
            call.reject("invalid_args", "uri is required");
            return;
        }
        getBridge().execute(() -> {
            try {
                Uri uri = Uri.parse(uriString);
                File dir = screenshotsDir();
                if (!dir.exists() && !dir.mkdirs()) {
                    throw new IOException("cannot create " + dir);
                }
                String fileName = fileNameFor(takenAt, mediaId, name, mime);
                File destination = new File(dir, fileName);
                long size = copyStream(uri, destination);
                String thumbFileName = copyThumb(uri, fileName);
                File thumb = thumbFileName == null ? destination : new File(thumbsDir(), thumbFileName);
                JSObject ret = new JSObject();
                ret.put("path", destination.getAbsolutePath());
                ret.put("fileName", fileName);
                ret.put("thumbPath", thumb.getAbsolutePath());
                ret.put("thumbFileName", thumbFileName == null ? fileName : thumbFileName);
                ret.put("size", size);
                ret.put("takenAt", takenAt);
                Log.i(TAG, "kept " + fileName + " (" + size + " bytes)");
                call.resolve(ret);
            } catch (Exception e) {
                Log.e(TAG, "copyToApp failed", e);
                call.reject("copy_failed", e.getMessage(), e);
            }
        });
    }

    /** Delete every stored copy, used once when the legacy all-gallery shelf is cleared. */
    @PluginMethod
    public void clearAll(PluginCall call) {
        getBridge().execute(() -> {
            try {
                deleteTree(screenshotsDir());
                call.resolve();
            } catch (Exception e) {
                Log.e(TAG, "clearAll failed", e);
                call.reject("clear_failed", e.getMessage(), e);
            }
        });
    }

    /** Delete the app's copy. The gallery original is never touched. */
    @PluginMethod
    public void remove(PluginCall call) {
        String path = call.getString("path");
        String thumbPath = call.getString("thumbPath");
        if (path != null && !path.isEmpty() && !deleteInside(path)) {
            call.reject("invalid_path", "path is outside screenshot storage");
            return;
        }
        if (thumbPath != null && !thumbPath.isEmpty() && !deleteInside(thumbPath)) {
            call.reject("invalid_path", "thumbnail is outside screenshot storage");
            return;
        }
        call.resolve();
    }

    // ────────────────────────────── Detail ─────────────────────────────

    private static String[] projection() {
        if (Build.VERSION.SDK_INT >= 29) {
            return new String[] {
                MediaStore.Images.Media._ID,
                MediaStore.Images.Media.DISPLAY_NAME,
                MediaStore.Images.Media.DATE_ADDED,
                MediaStore.Images.Media.DATE_TAKEN,
                MediaStore.Images.Media.SIZE,
                MediaStore.Images.Media.MIME_TYPE,
                MediaStore.Images.Media.RELATIVE_PATH
            };
        }
        return new String[] {
            MediaStore.Images.Media._ID,
            MediaStore.Images.Media.DISPLAY_NAME,
            MediaStore.Images.Media.DATE_ADDED,
            MediaStore.Images.Media.DATE_TAKEN,
            MediaStore.Images.Media.SIZE,
            MediaStore.Images.Media.MIME_TYPE,
            MediaStore.Images.Media.DATA
        };
    }

    private static Uri itemUri(long id) {
        return ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id);
    }

    /**
     * Read a JS number as a long. {@link PluginCall#getLong} only accepts a
     * Java Long, but the bridge hands small JS integers over as Integer, so a
     * MediaStore id would silently become 0.
     */
    private static long longValue(PluginCall call, String name, long defaultValue) {
        Object value = call.getData().opt(name);
        return value instanceof Number ? ((Number) value).longValue() : defaultValue;
    }

    /** One MediaStore row as a JS object, or null when it isn't a screenshot. */
    private static JSObject readRow(Cursor cursor) {
        int idIndex = cursor.getColumnIndex(MediaStore.Images.Media._ID);
        int nameIndex = cursor.getColumnIndex(MediaStore.Images.Media.DISPLAY_NAME);
        int addedIndex = cursor.getColumnIndex(MediaStore.Images.Media.DATE_ADDED);
        int takenIndex = cursor.getColumnIndex(MediaStore.Images.Media.DATE_TAKEN);
        int sizeIndex = cursor.getColumnIndex(MediaStore.Images.Media.SIZE);
        int mimeIndex = cursor.getColumnIndex(MediaStore.Images.Media.MIME_TYPE);
        int folderIndex = Build.VERSION.SDK_INT >= 29
                ? cursor.getColumnIndex(MediaStore.Images.Media.RELATIVE_PATH)
                : cursor.getColumnIndex(MediaStore.Images.Media.DATA);
        if (idIndex < 0) return null;

        String name = nameIndex >= 0 && !cursor.isNull(nameIndex) ? cursor.getString(nameIndex) : "";
        String mime = mimeIndex >= 0 && !cursor.isNull(mimeIndex) ? cursor.getString(mimeIndex) : "";
        String folder = folderIndex >= 0 && !cursor.isNull(folderIndex) ? cursor.getString(folderIndex) : "";
        if (!mime.isEmpty() && !mime.startsWith("image/")) return null;
        if (!isScreenshot(name, folder)) return null;

        long id = cursor.getLong(idIndex);
        long added = addedIndex >= 0 && !cursor.isNull(addedIndex) ? cursor.getLong(addedIndex) : 0;
        long taken = takenIndex >= 0 && !cursor.isNull(takenIndex) ? cursor.getLong(takenIndex) : 0;
        long size = sizeIndex >= 0 && !cursor.isNull(sizeIndex) ? cursor.getLong(sizeIndex) : 0;

        JSObject item = new JSObject();
        item.put("mediaId", id);
        item.put("uri", itemUri(id).toString());
        item.put("name", name.isEmpty() ? "Screenshot" : name);
        item.put("mime", mime);
        item.put("folder", folder);
        item.put("size", size);
        item.put("takenAt", taken > 0 ? taken : added * 1000L);
        return item;
    }

    /**
     * Screenshots live in a folder and/or file name that says "screenshot".
     * OEMs disagree on the folder (Pictures/Screenshots, DCIM/Screenshots,
     * Screenshots), so both halves are checked; screen recordings are the one
     * thing the loose match would otherwise pull in.
     */
    private static boolean isScreenshot(String name, String folder) {
        String haystack = ((name == null ? "" : name) + " " + (folder == null ? "" : folder))
                .toLowerCase(Locale.ROOT);
        if (haystack.contains("screen recording")
                || haystack.contains("screen_recording")
                || haystack.contains("screenrecord")
                || haystack.contains("screen-record")) {
            return false;
        }
        return haystack.contains("screenshot")
                || haystack.contains("screen_shot")
                || haystack.contains("screen-shot")
                || haystack.contains("截图")
                || haystack.contains("スクリーンショット");
    }

    // ─────────────────────────────── Files ─────────────────────────────

    private File screenshotsDir() {
        return new File(getContext().getFilesDir(), RELATIVE_DIR);
    }

    private File thumbsDir() {
        return new File(screenshotsDir(), THUMB_DIR);
    }

    private static String fileNameFor(long takenAt, long mediaId, String name, String mime) {
        String id = mediaId > 0 ? String.valueOf(mediaId) : "x";
        return "screenshot-" + takenAt + "-" + id + "." + extensionFor(name, mime);
    }

    private static String extensionFor(String name, String mime) {
        String lower = name == null ? "" : name.toLowerCase(Locale.ROOT);
        int dot = lower.lastIndexOf('.');
        if (dot >= 0 && dot < lower.length() - 1) {
            String ext = lower.substring(dot + 1).replaceAll("[^a-z0-9]", "");
            if (ext.matches("png|jpe?g|webp|gif|bmp|heic|heif")) {
                return ext.startsWith("jpeg") ? "jpg" : ext;
            }
        }
        if ("image/png".equals(mime)) return "png";
        if ("image/webp".equals(mime)) return "webp";
        if ("image/gif".equals(mime)) return "gif";
        if ("image/bmp".equals(mime)) return "bmp";
        if (mime != null && mime.startsWith("image/hei")) return "heic";
        return "jpg";
    }

    private long copyStream(Uri uri, File destination) throws IOException {
        ContentResolver resolver = getContext().getContentResolver();
        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) throw new IOException("cannot open " + uri);
            try (FileOutputStream out = new FileOutputStream(destination)) {
                byte[] buffer = new byte[64 * 1024];
                long total = 0;
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                    total += read;
                }
                out.flush();
                if (total == 0) throw new IOException("empty stream for " + uri);
                return total;
            }
        }
    }

    /**
     * Decode a downscaled copy for the grid. inSampleSize keeps the decoded
     * bitmap small; the final scale caps it at {@link #THUMB_WIDTH}.
     */
    private String copyThumb(Uri uri, String fileName) {
        ContentResolver resolver = getContext().getContentResolver();
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            try (InputStream in = resolver.openInputStream(uri)) {
                if (in == null) return null;
                BitmapFactory.decodeStream(in, null, bounds);
            }
            if (bounds.outWidth <= 0) return null;

            int sample = 1;
            while (bounds.outWidth / (sample * 2) >= THUMB_WIDTH) sample *= 2;

            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inSampleSize = sample;
            Bitmap decoded;
            try (InputStream in = resolver.openInputStream(uri)) {
                if (in == null) return null;
                decoded = BitmapFactory.decodeStream(in, null, options);
            }
            if (decoded == null) return null;

            Bitmap thumb = decoded;
            if (decoded.getWidth() > THUMB_WIDTH) {
                int height = Math.max(1, Math.round(decoded.getHeight() * (THUMB_WIDTH / (float) decoded.getWidth())));
                thumb = Bitmap.createScaledBitmap(decoded, THUMB_WIDTH, height, true);
                if (thumb != decoded) decoded.recycle();
            }

            File dir = thumbsDir();
            if (!dir.exists() && !dir.mkdirs()) {
                thumb.recycle();
                return null;
            }
            String thumbName = stripExtension(fileName) + ".jpg";
            try (FileOutputStream out = new FileOutputStream(new File(dir, thumbName))) {
                thumb.compress(Bitmap.CompressFormat.JPEG, 80, out);
            } finally {
                thumb.recycle();
            }
            return thumbName;
        } catch (Exception e) {
            // A thumbnail is an optimisation; the full image still works.
            Log.w(TAG, "thumbnail failed: " + e.getMessage());
            return null;
        }
    }

    private static String stripExtension(String fileName) {
        int dot = fileName.lastIndexOf('.');
        return dot > 0 ? fileName.substring(0, dot) : fileName;
    }

    /** Delete a file or directory tree under the plugin's private storage root. */
    private static void deleteTree(File file) {
        if (file == null || !file.exists()) return;
        if (file.isDirectory()) {
            File[] children = file.listFiles();
            if (children != null) {
                for (File child : children) deleteTree(child);
            }
        }
        if (!file.delete()) {
            Log.w(TAG, "could not delete " + file);
        }
    }

    /** Delete a file only if it sits under this plugin's storage root. */
    private boolean deleteInside(String path) {
        try {
            File root = screenshotsDir().getCanonicalFile();
            File file = new File(path).getCanonicalFile();
            if (!file.getPath().startsWith(root.getPath() + File.separator)) return false;
            if (file.exists() && !file.delete()) {
                Log.w(TAG, "could not delete " + file);
                return false;
            }
            return true;
        } catch (IOException e) {
            return false;
        }
    }
}
