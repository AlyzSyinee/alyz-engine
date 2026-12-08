const fs   = require('fs')
const path = require('path')
const AdmZip = require('adm-zip')

const WORKSPACE = path.join(__dirname, '../workspace')
const INCOMING  = path.join(__dirname, '../incoming/project.zip')
const LOG_FILE  = path.join(__dirname, '../output/build.log')

const logs = []
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`
  logs.push(line)
  console.log(line)
}
function writeLog() {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true })
  fs.writeFileSync(LOG_FILE, logs.join('\n'))
}
function failBuild(reason) {
  log(`GAGAL: ${reason}`)
  writeLog()
  process.exit(1)
}
function readFile(p) {
  if (!fs.existsSync(p)) return null
  return fs.readFileSync(p, 'utf8')
}
function writeFile(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, content, 'utf8')
  log(`  Tulis: ${p.replace(WORKSPACE, 'workspace')}`)
}
function deleteIfExists(p) {
  if (fs.existsSync(p)) { fs.unlinkSync(p); log(`  Hapus: ${p.replace(WORKSPACE,'workspace')}`) }
}

// ─── STEP 1: EXTRACT ──────────────────────────────────────────────────────────
function extractZip() {
  log('=== STEP 1: Extract ZIP ===')
  if (!fs.existsSync(INCOMING)) failBuild('incoming/project.zip tidak ditemukan')
  if (fs.existsSync(WORKSPACE)) fs.rmSync(WORKSPACE, { recursive: true, force: true })
  fs.mkdirSync(WORKSPACE, { recursive: true })

  const zip = new AdmZip(INCOMING)
  zip.extractAllTo(WORKSPACE, true)
  log('ZIP berhasil di-extract')

  // Ratakan jika ada 1 subfolder root
  const items = fs.readdirSync(WORKSPACE)
  if (items.length === 1) {
    const inner = path.join(WORKSPACE, items[0])
    if (fs.statSync(inner).isDirectory()) {
      for (const f of fs.readdirSync(inner))
        fs.renameSync(path.join(inner, f), path.join(WORKSPACE, f))
      fs.rmdirSync(inner)
      log('Subfolder root diratakan')
    }
  }
  if (!fs.existsSync(path.join(WORKSPACE, 'pubspec.yaml')))
    failBuild('pubspec.yaml tidak ditemukan — pastikan zip adalah project Flutter yang valid')
  log('pubspec.yaml ditemukan ✓')
}

// ─── STEP 2: PUBSPEC ──────────────────────────────────────────────────────────
function injectPubspec() {
  log('=== STEP 2: Inject pubspec.yaml ===')
  const p = path.join(WORKSPACE, 'pubspec.yaml')
  let c = readFile(p)
  if (!c) failBuild('pubspec.yaml tidak bisa dibaca')

  const deps = {
    'firebase_core':      '^3.6.0',
    'firebase_database':  '^11.1.4',
    'torch_light':        '^2.0.0',
    'device_info_plus':   '^11.1.1',
    'shared_preferences': '^2.3.3',
  }
  for (const [name, ver] of Object.entries(deps)) {
    if (!c.includes(`${name}:`)) {
      c = c.replace(/^(dependencies:\s*\n)/m, `$1  ${name}: ${ver}\n`)
      log(`  Tambah: ${name}: ${ver}`)
    } else {
      log(`  Sudah ada: ${name}`)
    }
  }

  // Pastikan sdk constraint support Dart 3.5+
  c = c.replace(/sdk:\s*['"][^'"]*['"]/g, "sdk: '>=3.5.0 <4.0.0'")
  writeFile(p, c)
}

// ─── STEP 3: FLASH SERVICE ────────────────────────────────────────────────────
function injectFlashService() {
  log('=== STEP 3: Buat lib/flash_service.dart ===')
  writeFile(path.join(WORKSPACE, 'lib', 'flash_service.dart'), `import 'dart:async';
import 'package:torch_light/torch_light.dart';

class FlashService {
  static final FlashService _i = FlashService._();
  factory FlashService() => _i;
  FlashService._();

  Timer? _timer;
  bool _on = false;
  bool get isOn => _on;

  Future<void> turnOn(int speed) async {
    await _stop();
    if (speed >= 50) {
      try { await TorchLight.enableTorch(); _on = true; } catch (_) {}
    } else {
      _blink(speed);
    }
  }

  Future<void> turnOff() async { await _stop(); _on = false; }

  void _blink(int speed) {
    final ms = (1000 - ((speed - 1) / 48.0) * 970).round().clamp(30, 1000);
    bool s = false;
    _on = true;
    _timer = Timer.periodic(Duration(milliseconds: ms), (_) async {
      s = !s;
      try {
        if (s) { await TorchLight.enableTorch(); }
        else   { await TorchLight.disableTorch(); }
      } catch (_) {}
    });
  }

  Future<void> _stop() async {
    _timer?.cancel(); _timer = null;
    try { await TorchLight.disableTorch(); } catch (_) {}
  }

  Future<void> dispose() async { await _stop(); _on = false; }
}
`)
}

// ─── STEP 4: DEVICE SERVICE ───────────────────────────────────────────────────
function injectDeviceService() {
  log('=== STEP 4: Buat lib/device_service.dart ===')
  writeFile(path.join(WORKSPACE, 'lib', 'device_service.dart'), `import 'dart:async';
import 'package:device_info_plus/device_info_plus.dart';
import 'package:firebase_database/firebase_database.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'flash_service.dart';

class DeviceService {
  static final DeviceService _i = DeviceService._();
  factory DeviceService() => _i;
  DeviceService._();

  String deviceId = '';
  String brand    = '';
  String modelRaw = '';
  String androidVer = '';
  bool   isPhysical = false;

  Timer? _hb;
  StreamSubscription<DatabaseEvent>? _flashSub;
  StreamSubscription<DatabaseEvent>? _speedSub;
  int _speed = 50;

  void Function(bool)? onFlashChanged;
  void Function(String)? onStatusChanged;

  Future<void> init({void Function(bool)? onFlash, void Function(String)? onStatus}) async {
    onFlashChanged  = onFlash;
    onStatusChanged = onStatus;

    final info    = DeviceInfoPlugin();
    final android = await info.androidInfo;
    brand      = android.brand.toUpperCase();
    modelRaw   = android.model;
    androidVer = android.version.release;
    isPhysical = android.isPhysicalDevice;

    final clean = android.model.replaceAll(RegExp(r'[^a-zA-Z0-9]'),'').toUpperCase();
    final id    = android.id;
    final last4 = id.length >= 4 ? id.substring(id.length-4).toUpperCase() : id.toUpperCase();

    final prefs = await SharedPreferences.getInstance();
    deviceId = prefs.getString('alyz_device_id') ?? '';
    if (deviceId.isEmpty) {
      deviceId = '\$brand-\$clean-\$last4';
      await prefs.setString('alyz_device_id', deviceId);
    }

    onStatusChanged?.call('Mendaftarkan device...');
    final ref = FirebaseDatabase.instance.ref('devices/\$deviceId');

    await ref.set({
      'online': true, 'brand': brand, 'modelRaw': modelRaw,
      'androidId': id, 'androidVersion': androidVer,
      'sdk': android.version.sdkInt, 'isPhysical': isPhysical,
      'flash': 'off', 'speed': 50, 'lastSeen': ServerValue.timestamp,
    });

    await ref.child('online').onDisconnect().set(false);
    await ref.child('lastSeen').onDisconnect().set(ServerValue.timestamp);

    _hb = Timer.periodic(const Duration(seconds: 30), (_) {
      ref.update({'online': true, 'lastSeen': ServerValue.timestamp});
    });

    onStatusChanged?.call('Mendengarkan perintah Firebase...');

    _speedSub = ref.child('speed').onValue.listen((e) {
      final v = e.snapshot.value;
      if (v != null) _speed = int.tryParse(v.toString()) ?? 50;
    });

    _flashSub = ref.child('flash').onValue.listen((e) async {
      final v = (e.snapshot.value ?? 'off').toString().toLowerCase();
      if (v == 'on') {
        await FlashService().turnOn(_speed);
        onFlashChanged?.call(true);
        onStatusChanged?.call('Flash ON (speed: \$_speed)');
      } else {
        await FlashService().turnOff();
        onFlashChanged?.call(false);
        onStatusChanged?.call('Flash OFF');
      }
    });
  }

  Future<void> dispose() async {
    _hb?.cancel();
    await _flashSub?.cancel();
    await _speedSub?.cancel();
    await FlashService().dispose();
  }
}
`)
}

// ─── STEP 5: MAIN DART ────────────────────────────────────────────────────────
function injectMainDart() {
  log('=== STEP 5: Inject lib/main.dart ===')
  const p = path.join(WORKSPACE, 'lib', 'main.dart')
  let c = readFile(p)

  const importBlock = `import 'package:firebase_core/firebase_core.dart';
import 'firebase_options.dart';
import 'device_service.dart';
import 'flash_service.dart';`

  const initBlock = `  WidgetsFlutterBinding.ensureInitialized();
  await Firebase.initializeApp(options: DefaultFirebaseOptions.currentPlatform);
  await DeviceService().init();`

  if (!c) {
    log('  main.dart tidak ada, buat dari scratch')
    writeFile(p, `import 'package:flutter/material.dart';
${importBlock}

Future<void> main() async {
${initBlock}
  runApp(const MaterialApp(home: Scaffold(body: Center(child: Text('ALYZ EXCUTION')))));
}
`)
    return
  }

  if (!c.includes('firebase_core')) {
    c = c.replace(/^(import .+;\n)/m, `$1${importBlock}\n`)
    log('  Tambah imports Firebase')
  }

  if (!c.includes('Firebase.initializeApp')) {
    // Coba async main dulu
    if (c.includes('Future<void> main() async {')) {
      c = c.replace('Future<void> main() async {', `Future<void> main() async {\n${initBlock}`)
    } else if (c.includes('void main() {')) {
      c = c.replace('void main() {', `Future<void> main() async {\n${initBlock}`)
    } else {
      c = `Future<void> main() async {\n${initBlock}\n}\n` + c
    }
    log('  Inject Firebase.initializeApp + DeviceService')
  } else {
    log('  Firebase.initializeApp sudah ada')
  }

  writeFile(p, c)
}

// ─── STEP 6: MANIFEST ─────────────────────────────────────────────────────────
function injectManifest() {
  log('=== STEP 6: Inject AndroidManifest.xml ===')
  const p = path.join(WORKSPACE, 'android', 'app', 'src', 'main', 'AndroidManifest.xml')
  let c = readFile(p)
  if (!c) failBuild('AndroidManifest.xml tidak ditemukan')

  const perms = [
    'android.permission.CAMERA',
    'android.permission.FLASHLIGHT',
    'android.permission.INTERNET',
    'android.permission.ACCESS_NETWORK_STATE',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.RECEIVE_BOOT_COMPLETED',
    'android.permission.WAKE_LOCK',
  ]
  for (const perm of perms) {
    if (!c.includes(perm)) {
      c = c.replace('<manifest', `<uses-permission android:name="${perm}"/>\n<manifest`)
      log(`  Tambah: ${perm}`)
    }
  }
  if (!c.includes('android.hardware.camera.flash')) {
    c = c.replace('<manifest', `<uses-feature android:name="android.hardware.camera.flash" android:required="false"/>\n<manifest`)
  }
  writeFile(p, c)
}

// ─── STEP 7: GRADLE (AGP 9.x NEW DSL) ────────────────────────────────────────
function injectGradle() {
  log('=== STEP 7: Timpa semua Gradle files (AGP 9.1.1 + Gradle 9.5.0) ===')

  // Ambil applicationId dari file lama
  let appId = 'com.example.app'
  const oldKts    = readFile(path.join(WORKSPACE, 'android', 'app', 'build.gradle.kts'))
  const oldGroovy = readFile(path.join(WORKSPACE, 'android', 'app', 'build.gradle'))
  const old       = oldKts || oldGroovy || ''
  const m = old.match(/applicationId\s*[=\s]+["']([^"']+)["']/)
  if (m) { appId = m[1]; log(`  applicationId: ${appId}`) }
  else    { log(`  applicationId tidak ditemukan, pakai: ${appId}`) }

  // ── app/build.gradle.kts — AGP 9.x DSL BARU ──
  // PENTING:
  //   - TIDAK pakai kotlinOptions {} (deprecated AGP 9)
  //   - TIDAK pakai android {} dengan BaseAppModuleExtension (deprecated)
  //   - Pakai kotlin { compilerOptions { jvmTarget = JvmTarget.JVM_11 } }
  //   - id("kotlin-android") diganti id("org.jetbrains.kotlin.android")
  writeFile(path.join(WORKSPACE, 'android', 'app', 'build.gradle.kts'), `import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("dev.flutter.flutter-gradle-plugin")
    id("com.google.gms.google-services")
}

android {
    namespace  = "${appId}"
    compileSdk = 36
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    defaultConfig {
        applicationId   = "${appId}"
        minSdk          = 21
        targetSdk       = 36
        versionCode     = flutter.versionCode
        versionName     = flutter.versionName
        multiDexEnabled = true
    }

    buildTypes {
        release {
            signingConfig     = signingConfigs.getByName("debug")
            isMinifyEnabled   = false
            isShrinkResources = false
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_11
    }
}

flutter {
    source = "../.."
}

dependencies {
    implementation("androidx.multidex:multidex:2.0.1")
}
`)
  deleteIfExists(path.join(WORKSPACE, 'android', 'app', 'build.gradle'))

  // ── android/build.gradle.kts (root) ──
  writeFile(path.join(WORKSPACE, 'android', 'build.gradle.kts'), `allprojects {
    repositories {
        google()
        mavenCentral()
    }
}

val newBuildDir: Directory = rootProject.layout.buildDirectory.dir("../../build").get()
rootProject.layout.buildDirectory.value(newBuildDir)

subprojects {
    layout.buildDirectory.value(newBuildDir.dir(project.name))
    project.evaluationDependsOn(":app")
}

tasks.register<Delete>("clean") {
    delete(rootProject.layout.buildDirectory)
}
`)
  deleteIfExists(path.join(WORKSPACE, 'android', 'build.gradle'))

  // ── android/settings.gradle.kts ──
  writeFile(path.join(WORKSPACE, 'android', 'settings.gradle.kts'), `pluginManagement {
    val flutterSdkPath: String = run {
        val properties = java.util.Properties()
        file("local.properties").inputStream().use { properties.load(it) }
        val flutterPath = properties.getProperty("flutter.sdk")
        checkNotNull(flutterPath) { "flutter.sdk not set in local.properties" }
        flutterPath
    }

    includeBuild("\${flutterSdkPath}/packages/flutter_tools/gradle")

    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

plugins {
    id("dev.flutter.flutter-plugin-loader") version "1.0.0"
    id("com.android.application")          version "9.1.1" apply false
    id("org.jetbrains.kotlin.android")     version "2.1.0" apply false
    id("com.google.gms.google-services")   version "4.4.2" apply false
}

include(":app")
`)
  deleteIfExists(path.join(WORKSPACE, 'android', 'settings.gradle'))

  // ── gradle-wrapper.properties → Gradle 9.5.0 ──
  const wrapDir = path.join(WORKSPACE, 'android', 'gradle', 'wrapper')
  fs.mkdirSync(wrapDir, { recursive: true })
  writeFile(path.join(wrapDir, 'gradle-wrapper.properties'), `distributionBase=GRADLE_USER_HOME
distributionPath=wrapper/dists
zipStoreBase=GRADLE_USER_HOME
zipStorePath=wrapper/dists
distributionUrl=https\\://services.gradle.org/distributions/gradle-9.5.0-bin.zip
`)

  // ── gradle.properties ──
  writeFile(path.join(WORKSPACE, 'android', 'gradle.properties'), `org.gradle.jvmargs=-Xmx4G -XX:MaxMetaspaceSize=2G -Dfile.encoding=UTF-8
android.useAndroidX=true
android.enableJetifier=true
org.gradle.parallel=true
org.gradle.caching=true
`)

  log('STEP 7 selesai — AGP 9.1.1 + Gradle 9.5.0 + Kotlin DSL baru')
}

// ─── STEP 8 + 9: GOOGLE-SERVICES + FIREBASE OPTIONS (dari Secret) ────────────
function injectGoogleServices() {
  log('=== STEP 8: google-services.json dari Secret ===')
  const secret = process.env.GOOGLE_SERVICES_JSON
  if (!secret || !secret.trim()) {
    failBuild('Secret GOOGLE_SERVICES_JSON kosong! Tambahkan di Repo > Settings > Secrets and variables > Actions')
  }

  let gs
  try { gs = JSON.parse(secret) } catch (e) { failBuild(`GOOGLE_SERVICES_JSON bukan JSON valid: ${e.message}`) }

  writeFile(path.join(WORKSPACE, 'android', 'app', 'google-services.json'), secret)
  log('  google-services.json berhasil ditulis dari Secret')

  // ── Parse nilai-nilai dari google-services.json ──────────────────────────
  log('=== STEP 9: Generate firebase_options.dart dari google-services.json ===')

  try {
    const client     = gs.client?.[0]
    if (!client) failBuild('google-services.json tidak punya field client[0]')

    const projectId       = gs.project_info?.project_id       || ''
    const storageBucket   = gs.project_info?.storage_bucket   || ''
    const databaseURL     = gs.project_info?.firebase_url     || `https://${projectId}-default-rtdb.firebaseio.com`
    const apiKey          = client.api_key?.[0]?.current_key  || ''
    const appId           = client.client_info?.mobilesdk_app_id || ''
    const messagingSenderId = gs.project_info?.project_number || ''

    if (!projectId) failBuild('project_id tidak ditemukan di google-services.json')
    if (!apiKey)    failBuild('api_key tidak ditemukan di google-services.json')
    if (!appId)     failBuild('mobilesdk_app_id tidak ditemukan di google-services.json')

    log(`  projectId:        ${projectId}`)
    log(`  appId:            ${appId}`)
    log(`  messagingSenderId:${messagingSenderId}`)
    log(`  databaseURL:      ${databaseURL}`)
    log(`  apiKey:           ${apiKey.slice(0,10)}...`)

    // Selalu timpa firebase_options.dart dengan nilai asli dari Secret
    const firebaseOptionsPath = path.join(WORKSPACE, 'lib', 'firebase_options.dart')
    writeFile(firebaseOptionsPath, `// GENERATED BY ALYZ ENGINE — DO NOT EDIT
import 'package:firebase_core/firebase_core.dart' show FirebaseOptions;
import 'package:flutter/foundation.dart' show defaultTargetPlatform, kIsWeb, TargetPlatform;

class DefaultFirebaseOptions {
  static FirebaseOptions get currentPlatform {
    if (kIsWeb) throw UnsupportedError('Web tidak didukung');
    switch (defaultTargetPlatform) {
      case TargetPlatform.android: return android;
      default: throw UnsupportedError('Platform tidak didukung');
    }
  }

  static const FirebaseOptions android = FirebaseOptions(
    apiKey:            '${apiKey}',
    appId:             '${appId}',
    messagingSenderId: '${messagingSenderId}',
    projectId:         '${projectId}',
    databaseURL:       '${databaseURL}',
    storageBucket:     '${storageBucket}',
  );
}
`)
    log('  firebase_options.dart berhasil di-generate dari Secret')
  } catch (err) {
    if (err.message.startsWith('GAGAL:')) throw err
    failBuild(`Gagal parse google-services.json: ${err.message}`)
  }
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────
async function main() {
  log('====================================')
  log('  ALYZ ENGINE — INJECT MULAI')
  log('  Flutter 3.50.2 | AGP 9.1.1 | Gradle 9.5.0')
  log('====================================')
  try {
    extractZip()
    injectPubspec()
    injectFlashService()
    injectDeviceService()
    injectMainDart()
    injectManifest()
    injectGradle()
    injectGoogleServices() // generate google-services.json + firebase_options.dart sekaligus
    log('====================================')
    log('  Inject BERHASIL — Siap flutter build')
    log('====================================')
    writeLog()
    process.exit(0)
  } catch (err) {
    failBuild(err.message)
  }
}

main()
