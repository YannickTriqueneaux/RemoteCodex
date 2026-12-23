# RemoteCodex

**Pilote Codex sur ton PC Windows depuis Android.** Retrouve tes projets et tes conversations, envoie un vocal ou une capture, suis les commandes en direct et prends la main sur le bureau quand tu as besoin d’intervenir.

RemoteCodex est un compagnon Android indépendant pour Codex. L’app se connecte à une passerelle installée sur ton PC, qui utilise ton installation de Codex CLI, tes fournisseurs et tes projets. L’interface est disponible en APK ou dans Chrome.

## Ce que tu peux faire

| Fonction | Depuis Android |
| --- | --- |
| **Gérer tes projets** | Parcourir les lecteurs et dossiers du PC, associer un projet à un dossier existant ou créer le dossier et le projet du même nom. |
| **Reprendre une session** | Retrouver les sessions par projet, consulter leur état et reprendre une conversation. La CLI et Android peuvent suivre la même session lorsqu’elles utilisent le même serveur Codex. |
| **Suivre le travail de Codex** | Lire les réponses, les plans, les résumés de réflexion et les sorties de commandes. Déplier une commande pour en voir le détail et répondre aux demandes d’approbation prises en charge. |
| **Envoyer des vocaux** | Enregistrer jusqu’à trois minutes avec un indicateur de niveau, annuler ou envoyer. Le modèle reçoit l’audio s’il l’accepte. Sinon, Whisper transcrit le vocal sur le PC. L’enregistrement reste réécoutable dans le fil. |
| **Joindre des fichiers** | Envoyer jusqu’à six pièces jointes pour un total de 16 Mo. Les images et les vidéos compatibles s’ouvrent dans une visionneuse avec zoom. |
| **Gérer la file d’attente** | Envoyer un nouveau message pendant un tour actif, modifier ou supprimer un message en attente, ou l’envoyer immédiatement. Choisir le modèle et l’effort de raisonnement. |
| **Regarder l’écran du PC** | Diffuser le bureau principal ou une fenêtre visible en 720p, 1080p ou 1440p selon la source. Le direct privilégie H.264 et peut basculer vers MJPEG. |
| **Contrôler le bureau** | Utiliser l’écran du téléphone comme pavé tactile, cliquer à la position du pointeur et zoomer autour de lui. Taper du texte dans la fenêtre active, envoyer Retour arrière ou Entrée. |
| **Changer de PC ou de fournisseur** | Jumeler plusieurs PC, choisir un fournisseur Codex par PC et se connecter en Wi‑Fi, via un réseau privé Tailscale ou via un PC relais. |

Le contrôle d’écran exige une session Windows déverrouillée. RemoteCodex suspend les commandes lorsque Windows se verrouille et reprend le direct après le déverrouillage.

## Démarrage rapide

Ces commandes se lancent sous Windows, depuis le dossier qui contient ce README. Utilise le compte Windows qui exécute Codex.

1. **Prépare l’installateur** depuis une fenêtre PowerShell.

   ~~~powershell
   powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\build-installer.ps1
   ~~~

2. **Installe la passerelle.** Extrais l’archive `CodexRemote-Windows.zip`, puis exécute `install.cmd` en tant qu’administrateur depuis le dossier extrait. L’installateur réutilise les dépendances déjà présentes, configure HTTPS et prépare le lancement automatique à l’ouverture de session. Si Codex CLI vient d’être installé, termine sa connexion depuis le même compte Windows.
3. **Récupère l’adresse et le code de jumelage.**

   ~~~powershell
   & "$env:LOCALAPPDATA\CodexRemote\codex-remote.cmd" Status
   & "$env:LOCALAPPDATA\CodexRemote\codex-remote.cmd" Pair
   ~~~

4. **Connecte Android.** En Wi‑Fi, ouvre dans Chrome l’adresse HTTPS affichée par la passerelle et saisis le code de jumelage. Pour une installation utilisant un certificat local, installe d’abord sur Android le certificat d’autorité public `codex-remote-ca.crt` proposé par le PC. Tu peux ensuite utiliser **Ajouter à l’écran d’accueil** dans Chrome. [Installer un certificat sur Android](https://support.google.com/pixelphone/answer/2844832)

Sous Windows, les prochaines versions de l’installateur conservent le jumelage, les certificats et les données du profil. La passerelle tourne pendant que la session Windows est ouverte, y compris lorsque le PC est verrouillé.

## Compiler l’APK Android

L’APK est compatible à partir d’Android 8. Il intègre l’adresse HTTPS et le certificat public du PC pour lequel il est compilé. Il utilise une clé de signature locale stable pour que tu puisses installer les prochaines versions par-dessus la précédente.

Une fois la passerelle configurée, installe le **JDK 21**, les **Android SDK Build Tools 35** et la **plateforme Android 35**. Le script cherche ces outils dans le cache Android de RemoteCodex. Si tu les as installés ailleurs, indique leurs chemins.

~~~powershell
.\build-android.ps1 -JavaHome 'C:\Tools\jdk-21' -BuildTools 'C:\Android\Sdk\build-tools\35.0.0' -AndroidJar 'C:\Android\Sdk\platforms\android-35\android.jar'
~~~

Lance cette commande avec **PowerShell 7**. Le script affiche le lien **APK** après compilation et signature. Ouvre ce lien depuis le téléphone, installe l’APK et accorde l’autorisation du microphone au premier enregistrement.

## Se connecter hors du Wi‑Fi local

Connecte le PC et le téléphone au même réseau privé Tailscale. Sur le PC, dans un terminal administrateur, active l’accès à la passerelle.

~~~powershell
& "$env:LOCALAPPDATA\CodexRemote\tailscale.cmd" Enable
& "$env:LOCALAPPDATA\CodexRemote\tailscale.cmd" Status
~~~

Le port HTTPS par défaut est **8443**. Sur Android, ouvre l’adresse affichée ou saisis-la dans **Ajouter un PC…**. Utilise le même code de jumelage. La commande `Disable` coupe cet accès. Si tu utilises les scripts du dépôt, le même lanceur est disponible sous `.\tailscale.cmd`. [Documentation Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve)

Tu peux également utiliser un PC relais sur ton Wi‑Fi. Active d’abord Tailscale sur le PC distant, puis lance l’installateur sur le PC relais avec l’adresse Tailscale de la passerelle distante.

~~~powershell
.\install.cmd -RelayName 'PC distant' -RelayTarget 'https://pc-distant.exemple.ts.net:8443' -RelayPort 4325
~~~

Sélectionne ensuite le relais sur Android et saisis le code de jumelage du PC distant.

## Partager une session avec la CLI

Après installation, lance la CLI connectée au serveur partagé depuis le dossier de ton projet.

~~~powershell
& "$env:LOCALAPPDATA\CodexRemote\codex-remote.cmd" CLI
~~~

Utilise `/resume` pour rouvrir une conversation. Si un autre processus Codex écrit déjà dans une session, Android peut en afficher l’historique en lecture seule. Dans le navigateur de projets, un appui long sur une conversation permet de **Libérer la session** avant de la reprendre depuis un autre client.

## Lancer la passerelle depuis les sources

Pour un lancement manuel, il te faut **Node.js 22 ou ultérieur** et une version de **Codex CLI** compatible avec les sessions et la file de messages de l’App Server.

~~~powershell
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\run.ps1 Start -Project 'C:\Projets\MonProjet'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\run.ps1 Status
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\run.ps1 Restart -Project 'C:\Projets\MonProjet'
~~~

L’interface locale est accessible sur `http://127.0.0.1:4317`. Pour configurer HTTPS sur ton Wi‑Fi, utilise [`enable-lan.ps1`](enable-lan.ps1). Le mode direct utilise FFmpeg pour H.264. Pour les vocaux, installe FFmpeg et exécute [`setup-voice.ps1`](setup-voice.ps1) sur Windows x64 afin de préparer la transcription locale. Le script d’installation Windows configure ces dépendances lors de l’installation.

Le lanceur `Restart` redémarre la passerelle. Le serveur Codex partagé reste disponible sur `ws://127.0.0.1:4318`. [Documentation de l’App Server Codex](https://learn.chatgpt.com/docs/app-server)
