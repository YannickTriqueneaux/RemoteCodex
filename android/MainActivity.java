package com.codexremote.lan;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

public final class MainActivity extends Activity {
    private static final int BACKGROUND = Color.rgb(16, 24, 31);
    private static final int ATTACHMENT_REQUEST = 87;
    private static final int MICROPHONE_REQUEST = 88;
    private static final String PC_KEY = "pc:";
    private static final String LAST_PC = "last-pc";
    private static final String PROVIDERS_KEY = "providers:";
    private static final String RELAYS_KEY = "relays:";
    private static final String LAST_PROVIDER = "last-provider";
    private static final String TITLE_PREFIX = "Codex à distance · ";
    private SharedPreferences preferences;
    private Uri server;
    private String provider;
    private WebView webView;
    private LinearLayout offline;
    private TextView message;
    private boolean failed;
    private ValueCallback<Uri[]> attachmentCallback;
    private PermissionRequest microphoneRequest;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        preferences = getPreferences(MODE_PRIVATE);
        server = Uri.parse(preferences.getString(LAST_PC, BuildEndpoint.URL));
        provider = preferences.getString(LAST_PROVIDER, null);
        getWindow().setStatusBarColor(BACKGROUND);
        getWindow().setNavigationBarColor(BACKGROUND);
        FrameLayout page = new FrameLayout(this);
        page.setBackgroundColor(BACKGROUND);
        setContentView(page);

        webView = new WebView(this);
        webView.setBackgroundColor(BACKGROUND);
        WebSettings settings = webView.getSettings();
        settings.setUserAgentString(settings.getUserAgentString() + " CodexRemoteAndroid/1");
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false);
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                boolean audioOnly = request.getResources().length == 1 &&
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(request.getResources()[0]);
                if (!audioOnly || !sameServer(request.getOrigin()) || microphoneRequest != null) {
                    request.deny();
                } else if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                } else {
                    microphoneRequest = request;
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, MICROPHONE_REQUEST);
                }
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (microphoneRequest == request) microphoneRequest = null;
            }

            @Override
            public void onReceivedTitle(WebView view, String title) {
                String url = view.getUrl();
                if (url == null || !sameServer(Uri.parse(url)) || !title.startsWith(TITLE_PREFIX) ||
                        !Objects.equals(provider, Uri.parse(url).getQueryParameter("provider"))) return;
                String name = title.substring(TITLE_PREFIX.length()).trim();
                if (name.isEmpty()) return;
                preferences.edit().putString(PC_KEY + server, name).putString(LAST_PC, server.toString())
                    .putString(LAST_PROVIDER, provider).apply();
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (attachmentCallback != null) attachmentCallback.onReceiveValue(null);
                attachmentCallback = callback;
                Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                picker.addCategory(Intent.CATEGORY_OPENABLE);
                picker.setType("*/*");
                picker.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{
                    "image/*", "video/*", "application/pdf", "text/*", "application/json"
                });
                picker.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try {
                    startActivityForResult(picker, ATTACHMENT_REQUEST);
                } catch (ActivityNotFoundException unavailable) {
                    attachmentCallback = null;
                    callback.onReceiveValue(null);
                }
                return true;
            }
        });
        page.addView(webView, new FrameLayout.LayoutParams(-1, -1));

        offline = new LinearLayout(this);
        offline.setOrientation(LinearLayout.VERTICAL);
        offline.setGravity(Gravity.CENTER);
        offline.setPadding(dp(24), dp(24), dp(24), dp(24));
        offline.setBackgroundColor(BACKGROUND);
        message = new TextView(this);
        message.setTextColor(Color.WHITE);
        message.setTextSize(16);
        message.setGravity(Gravity.CENTER);
        offline.addView(message);
        Button retry = new Button(this);
        retry.setText("Réessayer");
        retry.setOnClickListener(view -> connect());
        offline.addView(retry);
        Button choosePc = new Button(this);
        choosePc.setText("Changer de PC");
        choosePc.setOnClickListener(view -> showComputers());
        offline.addView(choosePc);
        offline.setVisibility(View.GONE);
        page.addView(offline, new FrameLayout.LayoutParams(-1, -1));

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if ("codexremote".equals(uri.getScheme())) {
                    String from = view.getUrl();
                    if (request.isForMainFrame() && request.hasGesture() && "computers".equals(uri.getHost()) &&
                            from != null && sameServer(Uri.parse(from))) showComputers();
                    return true;
                }
                if (sameServer(uri)) return false;
                if (request.isForMainFrame() && ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (ActivityNotFoundException ignored) {
                        // The app stays on the current conversation if no browser is available.
                    }
                }
                return true;
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                if (!failed && sameServer(Uri.parse(url))) offline.setVisibility(View.GONE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && !failed && sameServer(request.getUrl()))
                    showError("PC inaccessible. Vérifie que le téléphone est sur le même Wi-Fi.");
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame() && sameServer(request.getUrl())) showError("La passerelle ne répond pas correctement.");
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                if (sameServer(Uri.parse(error.getUrl()))) showError("Certificat HTTPS du PC non reconnu. Installe son certificat CA dans Android.");
            }
        });
        connect();
    }

    private boolean sameServer(Uri uri) {
        return "https".equalsIgnoreCase(uri.getScheme()) &&
            server.getHost().equalsIgnoreCase(uri.getHost()) && effectivePort(server) == effectivePort(uri);
    }

    private int effectivePort(Uri uri) {
        return uri.getPort() == -1 ? 443 : uri.getPort();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void connect() {
        if (microphoneRequest != null) {
            microphoneRequest.deny();
            microphoneRequest = null;
        }
        webView.stopLoading();
        failed = false;
        String name = preferences.getString(PC_KEY + server, server.getAuthority());
        message.setText("Connexion à " + name + "…");
        offline.setVisibility(View.VISIBLE);
        Uri url = provider == null ? server : server.buildUpon().appendQueryParameter("provider", provider).build();
        webView.loadUrl(url.toString());
    }

    private ArrayList<String> computerAddresses() {
        ArrayList<String> addresses = new ArrayList<>();
        addresses.add(server.toString());
        for (String key : preferences.getAll().keySet()) {
            if (key.startsWith(PC_KEY) && !key.equals(PC_KEY + server)) addresses.add(key.substring(PC_KEY.length()));
        }
        if (!addresses.contains(BuildEndpoint.URL)) addresses.add(BuildEndpoint.URL);
        for (String relay : discoveredRelays().keySet()) {
            if (!addresses.contains(relay)) addresses.add(relay);
        }
        return addresses;
    }

    private Map<String, String> discoveredRelays() {
        Map<String, String> entries = new LinkedHashMap<>();
        for (String key : preferences.getAll().keySet()) {
            if (!key.startsWith(RELAYS_KEY)) continue;
            Uri gateway = Uri.parse(key.substring(RELAYS_KEY.length()));
            try {
                JSONArray relays = new JSONArray(preferences.getString(key, "[]"));
                for (int i = 0; i < relays.length(); i++) {
                    JSONObject relay = relays.optJSONObject(i);
                    if (relay == null || relay.optString("name").isEmpty()) continue;
                    try {
                        String address = normalizeAddress(relay.optString("address"));
                        Uri url = Uri.parse(address);
                        if (url.getHost().equalsIgnoreCase(gateway.getHost()) && effectivePort(url) != effectivePort(gateway)) {
                            entries.put(address, relay.optString("name"));
                        }
                    } catch (URISyntaxException ignored) {
                        // Only addresses belonging to their advertising gateway appear in the picker.
                    }
                }
            } catch (JSONException ignored) {
                // There are no relays to show for this gateway.
            }
        }
        return entries;
    }

    private void showComputers() {
        String url = webView.getUrl();
        if (failed || url == null || !sameServer(Uri.parse(url))) {
            openComputerPicker();
            return;
        }
        Uri current = server;
        webView.evaluateJavascript("JSON.stringify({providers:document.documentElement.dataset.codexProviders," +
            "relays:document.documentElement.dataset.codexRelays})", result -> {
            if (!current.equals(server) || isFinishing()) return;
            try {
                Object raw = new JSONTokener(result).nextValue();
                if (raw instanceof String && !((String) raw).isEmpty()) {
                    JSONObject choices = new JSONObject((String) raw);
                    SharedPreferences.Editor edit = preferences.edit();
                    if (choices.has("providers")) edit.putString(PROVIDERS_KEY + current, choices.getString("providers"));
                    if (choices.has("relays")) edit.putString(RELAYS_KEY + current, choices.getString("relays"));
                    edit.apply();
                }
            } catch (JSONException ignored) {
                // A gateway without provider discovery still appears in the picker.
            }
            openComputerPicker();
        });
    }

    private static final class ComputerChoice {
        final String address;
        final String provider;

        ComputerChoice(String address, String provider) {
            this.address = address;
            this.provider = provider;
        }
    }

    private void openComputerPicker() {
        ArrayList<ComputerChoice> choices = new ArrayList<>();
        ArrayList<String> labels = new ArrayList<>();
        Map<String, String> advertised = discoveredRelays();
        int selected = 0;
        for (String address : computerAddresses()) {
            Uri uri = Uri.parse(address);
            String authority = uri.getAuthority();
            String relayName = advertised.get(address);
            String name = relayName == null ? preferences.getString(PC_KEY + address, authority) : relayName;
            JSONArray providers;
            try {
                providers = new JSONArray(preferences.getString(PROVIDERS_KEY + address, "[]"));
            } catch (JSONException invalid) {
                providers = new JSONArray();
            }
            boolean expanded = providers.length() > 1 || (address.equals(server.toString()) && provider != null);
            choices.add(new ComputerChoice(address, null));
            labels.add(expanded ? name + " · Tous les fournisseurs" : relayName != null ? name + " · Relais" :
                name.equals(authority) ? name : name + " · " + authority);
            if (!expanded) continue;
            for (int index = 0; index < providers.length(); index++) {
                JSONObject choice = providers.optJSONObject(index);
                if (choice == null) continue;
                String id = choice.optString("id");
                if (id.isEmpty() || id.length() > 200) continue;
                if (address.equals(server.toString()) && id.equals(provider)) selected = choices.size();
                choices.add(new ComputerChoice(address, id));
                labels.add(name + " · " + choice.optString("name", id));
            }
        }
        labels.add("Ajouter un PC…");
        final int current = selected;
        AlertDialog chooser = new AlertDialog.Builder(this).setTitle("Choisir un PC")
            .setSingleChoiceItems(labels.toArray(new String[0]), current, (dialog, position) -> {
                dialog.dismiss();
                if (position == choices.size()) showAddComputer();
                else if (position != current || failed) {
                    ComputerChoice choice = choices.get(position);
                    openComputer(choice.address, choice.provider);
                }
            })
            .setNegativeButton("Fermer", null).create();
        chooser.show();
    }

    private void showAddComputer() {
        EditText address = new EditText(this);
        address.setSingleLine(true);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        address.setHint("https://192.168.1.20:4320");
        LinearLayout field = new LinearLayout(this);
        field.setPadding(dp(24), dp(8), dp(24), 0);
        field.addView(address, new LinearLayout.LayoutParams(-1, -2));
        AlertDialog editor = new AlertDialog.Builder(this).setTitle("Ajouter un PC")
            .setMessage("Entre l’adresse HTTPS de sa passerelle Codex.")
            .setView(field).setNegativeButton("Annuler", null).setPositiveButton("Connecter", null).create();
        editor.setOnShowListener(dialog -> editor.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            try {
                String url = normalizeAddress(address.getText().toString());
                editor.dismiss();
                openComputer(url, null);
            } catch (URISyntaxException invalid) {
                address.setError("Entre une adresse HTTPS et son port.");
            }
        }));
        editor.show();
    }

    static String normalizeAddress(String input) throws URISyntaxException {
        String address = input.trim();
        URI uri = new URI(address.contains("://") ? address : "https://" + address);
        int port = uri.getPort();
        String path = uri.getRawPath();
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || port == 0 || port > 65535 ||
                uri.getRawUserInfo() != null || uri.getRawQuery() != null || uri.getRawFragment() != null ||
                (!path.isEmpty() && !"/".equals(path)))
            throw new URISyntaxException(address, "Expected an HTTPS origin");
        return new URI("https", null, uri.getHost().toLowerCase(Locale.ROOT), port == 443 ? -1 : port, "/", null, null).toString();
    }

    private void openComputer(String address, String selectedProvider) {
        CookieManager.getInstance().flush();
        server = Uri.parse(address);
        provider = selectedProvider;
        if (!preferences.contains(PC_KEY + address)) {
            preferences.edit().putString(PC_KEY + address, server.getAuthority()).apply();
        }
        connect();
    }

    private void showError(String error) {
        failed = true;
        message.setText(error + "\n" + server.getHost());
        offline.setVisibility(View.VISIBLE);
    }

    @Override
    protected void onStop() {
        CookieManager.getInstance().flush();
        super.onStop();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode != MICROPHONE_REQUEST || microphoneRequest == null) return;
        PermissionRequest request = microphoneRequest;
        microphoneRequest = null;
        if (results.length == 1 && results[0] == PackageManager.PERMISSION_GRANTED && sameServer(request.getOrigin())) {
            request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            request.deny();
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != ATTACHMENT_REQUEST || attachmentCallback == null) return;
        ValueCallback<Uri[]> callback = attachmentCallback;
        attachmentCallback = null;
        ArrayList<Uri> chosen = new ArrayList<>();
        if (result == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null) {
                for (int index = 0; index < clip.getItemCount(); index++) {
                    Uri uri = clip.getItemAt(index).getUri();
                    if (uri != null && "content".equals(uri.getScheme())) chosen.add(uri);
                }
            } else {
                Uri uri = data.getData();
                if (uri != null && "content".equals(uri.getScheme())) chosen.add(uri);
            }
        }
        callback.onReceiveValue(chosen.isEmpty() ? null : chosen.toArray(new Uri[0]));
    }

    @Override
    public void onBackPressed() {
        if (failed) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript(
            "(function(){var d=document.querySelector('dialog[open]');if(d){d.close();return true;}" +
            "var b=document.getElementById('back');if(b&&!b.hidden){b.click();return true;}" +
            "return document.getElementById('pc-picker') ? false : 'legacy';})()",
            result -> {
                if (!"true".equals(result)) {
                    if ("\"legacy\"".equals(result) && computerAddresses().size() > 1) showComputers();
                    else super.onBackPressed();
                }
            }
        );
    }
}
