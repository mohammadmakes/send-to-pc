<div align="center">

<img src="icon.png" width="88" alt="">

# Send to PC

**Send photos, videos and files from an iPhone to a Windows PC, without a cable.**

Open the app, scan the QR code, log in, and choose files.

[**Download for Windows**](../../releases/latest) &nbsp;·&nbsp; [First start and password](#first-start-where-is-the-password) &nbsp;·&nbsp; [Build it yourself](#build)

</div>

![The app on the PC with its QR code and received files, next to the phone showing 4 files saved](docs/ui/overview.png)

## Why this exists

There are many apps that move files from a phone to a PC. This one was made to stay small and simple.

- **Light.** One 38 MB setup file, with nothing else to install.
- **No ads.** No sign-up and no paid version either.
- **Nothing to install on the phone.** It works in Safari.
- **Files stay on your network.** They go straight from the phone to the PC, not through a website or cloud.
- **Runs quietly by the clock.** Close the window and it keeps receiving files. Choose **Quit** and phones can no longer connect.

## On the phone

![Four phone screens: log in, choose files, sending with percent and speed, and done](docs/ui/phone.png)

## On the PC

![Two app windows: receiving files with percent and speed, and the settings](docs/ui/pc.png)

## Install

<img src="docs/ui/pc-setup.png" width="380" align="right" alt="Setup window with an Install button">

1. Download **SendToPC-setup.exe** from [Releases](../../releases/latest).
2. Open it. If Windows shows a warning, press **More info**, then **Run anyway**. It appears because the file is not signed by a company.
3. Press **Install**, then **Finish**.
4. If Windows asks about the firewall, allow **private networks**.

Needs 64-bit Windows 10 or 11 with Microsoft Edge. The PC and the phone must be on the same router. Guest WiFi and mobile data don't work.

<br clear="both">

## First start: where is the password?

Nobody has to send you a password. Each PC makes its own the first time the app opens.

1. Open **Send to PC** on the PC.
2. Look at the bottom left of the window. The **User ID** is there, and on a new PC it is `user`.
3. Press **Show** next to **Password** to see the password. It looks like `abcd-2345-efgh`, but yours will be different.
4. Scan the QR code with the iPhone camera and open the link.
5. Type that User ID and password on the phone and press **Log in**.

> [!TIP]
> **Forgot it?** Open the app and press **Show** again. The password stays the same until you change it or uninstall the app.

To choose your own, open **Settings**, change the User ID or password, and press **Save**. Every phone then has to log in again.

Files are saved in **iPhone Uploads** on the Desktop. You can choose another folder in Settings.

> [!IMPORTANT]
> The connection between the phone and the PC is not encrypted (it is `http`). Use the app on a network you trust, such as home or office WiFi, and use a password you don't use anywhere else.

## Closing and updating

Closing the window does not stop the app. It moves to a small icon by the clock, under the **^** arrow.

- **Click the icon** to open the window again.
- **Right-click it** and choose **Quit** to stop. Phones can't connect after that.
- To make closing the window stop the app, turn off **Keep running when closed** in Settings.

When a new version is out, the app shows it at the top of the window. Press **Update now** and it installs the new version and opens again. Your login and settings stay the same. To look for one yourself, open **Settings** and press **Check now**.

## Build

On Windows with Node.js 22 or newer:

```
node launcher/build.mjs
```

This makes `Send to PC.exe` and `SendToPC-setup.exe`. A setup file built on your PC has a version ending in `.0`.

Every push to `main` makes a release: GitHub builds the setup file, installs, updates and uninstalls it on a clean Windows, and publishes it if all of that works. Installed apps then offer the update. The last part of the version number counts these builds. Changes to only `.md` files or `docs` don't make a release.

<details>
<summary>What each file does</summary>

| File | What it does |
|---|---|
| `app.mjs` | Starts everything, keeps the settings, serves the dashboard to this PC only |
| `update.mjs` | Looks for a new release and downloads it |
| `server.mjs` | Phone server: login and uploads |
| `page.html` | The page on the phone |
| `dashboard.html` | The app window: QR code, transfers, settings |
| `qr.mjs` | Makes the QR code |
| `launcher/launcher.cs` | `Send to PC.exe`: the icon by the clock, with the program and Node.js inside it |
| `launcher/setup.cs` | The setup and uninstall windows |
| `launcher/identity.cs` | Gives the window and shortcuts their own taskbar icon |
| `launcher/build.mjs` | Builds both exe files |
| `.github/workflows/release.yml` | Builds, tries and publishes every new version |
| `tests/` | What GitHub tries before it publishes |

Settings and the login are kept in `%USERPROFILE%\.send-to-pc`, never in this repository.

</details>

## License

Send to PC is free to use, change and share under the [MIT License](LICENSE). The setup file also contains Node.js, which has [its own license](NODE-LICENSE.txt).
