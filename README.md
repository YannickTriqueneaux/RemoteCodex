# RemoteCodex

**Control Codex on your Windows PC from Android.** Pick up a conversation, send a voice note or screenshot, follow commands as they run, and take control of the desktop when you need to step in.

RemoteCodex is an independent Android companion for Codex. It connects to a gateway on your Windows PC and uses your existing Codex CLI setup, providers, and projects. Use it as an Android APK or open it in Chrome.

## Features

| Feature | What you can do from Android |
| --- | --- |
| **Manage projects** | Browse your PC's drives and folders. Link a project to an existing folder or create a project and a new folder with the same name. |
| **Resume sessions** | Find conversations by project, check their status, and pick up where you left off. Android and the CLI can follow the same session when they connect to the same Codex server. |
| **Follow Codex live** | See responses, plans, reasoning summaries, and command output as they arrive. Expand commands for details and respond to supported approval requests. |
| **Send voice notes** | Record up to three minutes with a live audio level indicator, then discard or send the recording. Models that support audio can receive it directly. For other models, Whisper transcribes it on the PC. You can replay the recording in the conversation. |
| **Attach files** | Send up to six attachments totaling 16 MB. Open supported images and videos in a viewer with zoom. |
| **Queue prompts** | Add prompts while Codex is working, then edit, remove, or send a queued prompt immediately. Choose the model and reasoning effort. |
| **Stream your PC screen** | View the primary desktop or a visible window at up to 720p, 1080p, or 1440p, depending on the source. Streaming prefers H.264 and can fall back to MJPEG. |
| **Control the desktop** | Use the phone as a touchpad. Tap to click at the pointer's current position and zoom around the pointer. Type into the active window or send Backspace and Enter. |
| **Switch PCs or providers** | Pair multiple PCs, select a Codex provider per PC, and connect over Wi-Fi, a private Tailscale network, or a relay PC. |

Desktop control requires an unlocked Windows session. RemoteCodex pauses input when Windows locks and resumes streaming after you unlock it.

## Quick start

Run these commands on Windows from the directory containing this README, using the Windows account that runs Codex.

1. **Build the installer** in PowerShell.

   ~~~powershell
   powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\build-installer.ps1
   ~~~

2. **Install the gateway.** Extract `CodexRemote-Windows.zip` and run `install.cmd` as administrator from the extracted folder. The installer reuses installed dependencies, sets up HTTPS, and configures the gateway to start at Windows sign-in. If Codex CLI was just installed, finish signing into it from the same Windows account.
3. **Get the address and pairing code.**

   ~~~powershell
   & "$env:LOCALAPPDATA\CodexRemote\codex-remote.cmd" Status
   & "$env:LOCALAPPDATA\CodexRemote\codex-remote.cmd" Pair
   ~~~

4. **Connect from Android.** On Wi-Fi, open the gateway's HTTPS address in Chrome and enter the pairing code. If your setup uses a local certificate, first install the public certificate authority file `codex-remote-ca.crt` provided by the PC. You can then use **Add to Home screen** in Chrome. [Install a certificate on Android](https://support.google.com/pixelphone/answer/2844832)

Installer upgrades preserve pairing, certificates, and profile data. The gateway runs while your Windows session is signed in, including while the PC is locked.

## Build the Android APK

The APK supports Android 8 and later. Each build includes the HTTPS address and public certificate of the Windows gateway it targets. A persistent local signing key lets you install new builds over the previous version.

After setting up the gateway, install **JDK 21**, **Android SDK Build Tools 35**, and **Android SDK Platform 35**. The script looks for these tools in RemoteCodex's Android cache. If you installed them elsewhere, pass their paths.

~~~powershell
.\build-android.ps1 -JavaHome 'C:\Tools\jdk-21' -BuildTools 'C:\Android\Sdk\build-tools\35.0.0' -AndroidJar 'C:\Android\Sdk\platforms\android-35\android.jar'
~~~

Run this command in **PowerShell 7**. After building and signing, the script prints the **APK** link. Open that link on your phone, install the APK, and grant microphone access when you first record a voice note.

## Connect away from home Wi-Fi

Connect the PC and phone to the same private Tailscale network. On the PC, enable access to the gateway from an administrator terminal.

~~~powershell
& "$env:LOCALAPPDATA\CodexRemote\tailscale.cmd" Enable
& "$env:LOCALAPPDATA\CodexRemote\tailscale.cmd" Status
~~~

The default HTTPS port is **8443**. On Android, open the displayed address or enter it under **Ajouter un PC…** (Add a PC). Use the same pairing code. Run `Disable` to turn off Tailscale access. If you're working from the repository, the same launcher is available as `.\tailscale.cmd`. [Tailscale Serve documentation](https://tailscale.com/docs/reference/tailscale-cli/serve)

You can also use a relay PC on your Wi-Fi network. First enable Tailscale on the remote PC. Then run the installer on the relay PC with the remote gateway's Tailscale address.

~~~powershell
.\install.cmd -RelayName 'Remote PC' -RelayTarget 'https://remote-pc.example.ts.net:8443' -RelayPort 4325
~~~

Select the relay on Android and enter the remote PC's pairing code.

## Share a session with the CLI

After installation, open a terminal in your project folder and launch the CLI connected to the shared Codex server.

~~~powershell
& "$env:LOCALAPPDATA\CodexRemote\codex-remote.cmd" CLI
~~~

Use `/resume` to reopen a conversation. If another Codex process is already writing to a session, Android can show its history in read-only mode. To take over from another client, press and hold the conversation in the project browser and choose **Libérer la session** (Release session).

## Run the gateway from source

For a manual setup, you need **Node.js 22 or later** and a version of **Codex CLI** that supports App Server sessions and prompt queuing.

~~~powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\run.ps1 Start -Project 'C:\Projects\MyProject'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\run.ps1 Status
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\run.ps1 Restart -Project 'C:\Projects\MyProject'
~~~

The local interface is available at `http://127.0.0.1:4317`. To set up HTTPS on your Wi-Fi network, use [`enable-lan.ps1`](enable-lan.ps1). Screen streaming uses FFmpeg for H.264. For voice notes, install FFmpeg and run [`setup-voice.ps1`](setup-voice.ps1) on Windows x64 to set up local transcription. The Windows installer configures these dependencies for you.

`Restart` restarts the gateway. The shared Codex server remains available at `ws://127.0.0.1:4318`. [Codex App Server documentation](https://learn.chatgpt.com/docs/app-server)
