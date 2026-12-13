package com.noorulislam.onenewshub;

import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(IncomingPdfPlugin.class);
        super.onCreate(savedInstanceState);

        // Android 15 forces edge-to-edge. Keep the system status/navigation bar
        // icons DARK so clock, battery, signal, notifications, etc. stay visible
        // against the app's light background.
        WindowInsetsControllerCompat insetsController =
                WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        insetsController.setAppearanceLightStatusBars(true);
        insetsController.setAppearanceLightNavigationBars(true);

        // Keep the WebView clear of the system bars AND the on-screen keyboard.
        // Without this, Android 15 edge-to-edge leaves focused inputs (search,
        // login, sign-up, Ask AI) hidden behind the keyboard because the page
        // never resizes.
        WebView webView = getBridge().getWebView();
        if (webView != null) {
            ViewCompat.setOnApplyWindowInsetsListener(webView, (v, windowInsets) -> {
                Insets systemBars = windowInsets.getInsets(
                        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
                Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());

                ViewGroup.MarginLayoutParams mlp = (ViewGroup.MarginLayoutParams) v.getLayoutParams();
                mlp.leftMargin = systemBars.left;
                mlp.rightMargin = systemBars.right;
                mlp.topMargin = systemBars.top;
                // When the keyboard is open its inset is larger than the nav bar;
                // using the max resizes the WebView so the page scrolls the
                // focused field into view.
                mlp.bottomMargin = Math.max(systemBars.bottom, ime.bottom);
                v.setLayoutParams(mlp);

                return WindowInsetsCompat.CONSUMED;
            });
            ViewCompat.requestApplyInsets(webView);
        }
    }
}
