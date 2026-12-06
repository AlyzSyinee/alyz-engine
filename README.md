# ALYZ ENGINE — Inject + Build

Repo ini adalah **otak** dari sistem ALYZ EXCUTION.  
Menerima zip Flutter mentah dari Bot WA, inject flash + Firebase, lalu build APK.

## Cara Kerja

1. Bot WA upload `incoming/project.zip` via GitHub API
2. Bot WA trigger `workflow_dispatch` di `build.yml`
3. GitHub Actions jalan:
   - `node engine/inject.js` — inject Firebase + flash ke project
   - `flutter pub get` — install dependencies
   - `flutter build apk --release` — build APK
   - APK disimpan di `output/app-release.apk` dan sebagai artifact
   - Log disimpan di `output/build.log`
4. Bot WA ambil APK via `.apk` di WhatsApp

## Setup Wajib

### 1. GitHub Secret
Tambahkan di **Repo > Settings > Secrets and variables > Actions > New repository secret**:

| Name | Value |
|------|-------|
| `GOOGLE_SERVICES_JSON` | Seluruh isi `google-services.json` dari Firebase Console |

**JANGAN** simpan `google-services.json` sebagai file di repo ini.

### 2. Izinkan GitHub Actions write
Repo > Settings > Actions > General > Workflow permissions > **Read and write permissions**

## Struktur Folder

```
engine/
├── .github/
│   └── workflows/
│       └── build.yml       ← Workflow utama
├── engine/
│   ├── inject.js           ← Script inject (otak)
│   └── package.json
├── incoming/
│   └── .gitkeep            ← Tempat zip masuk dari Bot
├── output/
│   ├── .gitkeep
│   ├── app-release.apk     ← APK hasil build
│   └── build.log           ← Log build
└── README.md
```

## Yang Di-inject ke Project Flutter User

1. `pubspec.yaml` — tambah `firebase_core`, `firebase_database`, `torch_light`, `device_info_plus`, `shared_preferences`
2. `lib/flash_service.dart` — service flash dengan speed 1-100
3. `lib/device_service.dart` — daftar device ke Firebase, heartbeat, listen flash command
4. `lib/main.dart` — inject `Firebase.initializeApp()` + `DeviceService().init()`, UI asli user TIDAK dihapus
5. `AndroidManifest.xml` — tambah permission CAMERA, FLASHLIGHT, INTERNET, dll
6. `android/app/build.gradle.kts` — minSdk 21, plugin google-services
7. `android/build.gradle.kts` — classpath google-services
8. `lib/firebase_options.dart` — placeholder (jika belum ada)
9. `android/app/google-services.json` — dari Secret, dihapus setelah build
