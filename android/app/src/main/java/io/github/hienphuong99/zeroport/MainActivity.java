package io.github.hienphuong99.zeroport;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;

public class MainActivity extends BridgeActivity {
    private final SaveSinkRegistry registry = new SaveSinkRegistry();
    private ClipboardManager clipboard;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        clipboard = getSystemService(ClipboardManager.class);
        if (bridge != null && bridge.getWebView() != null) {
            bridge.getWebView().addJavascriptInterface(new SaveBridge(), "zpAndroid");
        }
        // Let WebView handle history.pushState() / popstate (session, wall, menus) before exiting the app.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = bridge != null ? bridge.getWebView() : null;
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    setEnabled(true);
                }
            }
        });
    }

    @Override
    public void onDestroy() {
        registry.abortAll();
        super.onDestroy();
    }

    private final class SaveBridge {
        /** WebView refuses navigator.clipboard.readText(). Null when Android would not tell either (not the focused app). */
        @JavascriptInterface
        public String clipRead() {
            try {
                if (!hasWindowFocus()) {
                    return null;
                }
                ClipData clip = clipboard.getPrimaryClip();
                CharSequence text = clip == null || clip.getItemCount() == 0 ? null : clip.getItemAt(0).getText();
                return text == null ? "" : text.toString();
            } catch (Exception e) {
                return null;
            }
        }

        @JavascriptInterface
        public boolean tv() {
            return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_TYPE_MASK) == Configuration.UI_MODE_TYPE_TELEVISION;
        }

        /** Hides the system bars. Capacitor refuses the full screen that a page asks for. */
        @JavascriptInterface
        public void fullScreen(boolean on) {
            runOnUiThread(() -> {
                WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
                bars.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                if (on) {
                    bars.hide(WindowInsetsCompat.Type.systemBars());
                } else {
                    bars.show(WindowInsetsCompat.Type.systemBars());
                }
            });
        }

        @JavascriptInterface
        public int saveOpen(String name, String mime) {
            return registry.open(name, mime, (clean, type) -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues cv = new ContentValues();
                    cv.put(MediaStore.Downloads.DISPLAY_NAME, clean);
                    cv.put(MediaStore.Downloads.MIME_TYPE, type);
                    cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/ZeroPort");
                    cv.put(MediaStore.Downloads.IS_PENDING, 1);
                    final ContentResolver cr = getContentResolver();
                    final Uri uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                    if (uri == null) {
                        return null;
                    }
                    return new SaveSinkRegistry.Entry() {
                        @Override
                        public OutputStream openStream() throws Exception {
                            return cr.openOutputStream(uri);
                        }

                        @Override
                        public boolean commit() {
                            ContentValues done = new ContentValues();
                            done.put(MediaStore.Downloads.IS_PENDING, 0);
                            return cr.update(uri, done, null, null) > 0;
                        }

                        @Override
                        public void delete() {
                            cr.delete(uri, null, null);
                        }
                    };
                }
                File dir = new File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "ZeroPort");
                if (!dir.exists() && !dir.mkdirs()) {
                    return null;
                }
                final File target = SaveSinkRegistry.createUniqueFile(dir, clean);
                return new SaveSinkRegistry.Entry() {
                    @Override
                    public OutputStream openStream() throws Exception {
                        return new FileOutputStream(target);
                    }

                    @Override
                    public boolean commit() {
                        return true;
                    }

                    @Override
                    public void delete() {
                        //noinspection ResultOfMethodCallIgnored
                        target.delete();
                    }
                };
            });
        }

        @JavascriptInterface
        public boolean saveWrite(int id, String b64Chunk) {
            if (b64Chunk == null) {
                return false;
            }
            final byte[] bytes;
            try {
                bytes = Base64.decode(b64Chunk, Base64.DEFAULT);
            } catch (Exception e) {
                return false;
            }
            return registry.write(id, bytes);
        }

        @JavascriptInterface
        public boolean saveClose(int id, boolean ok) {
            return registry.close(id, ok);
        }
    }
}
