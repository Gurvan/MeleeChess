const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { SlippiGame } = require("@slippi/slippi-js");
const chokidar = require("chokidar");
const fs = require("fs-extra");
const path = require("node:path");
const express = require("express");
const cors = require("cors");

const PORT = 3001;
const localServerApp = express();
const SLIPPI_DOWNLOAD_URL = "https://slippi.gg/downloads";
const execFileAsync = promisify(execFile);
const USER_CONFIG_FILES = [
  "Dolphin.ini",
  "GCPadNew.ini",
  "GCKeyNew.ini",
  "GFX.ini",
  "Logger.ini",
  "Qt.ini",
  "WiimoteNew.ini",
];

let localServer;
let setupPromise;
let dolphin;

function getPaths() {
  const userDataPath = app.getPath("userData");
  const netplayPath = path.join(userDataPath, "netplay");
  const userPath = path.join(netplayPath, "User");

  return {
    appDataPath: app.getPath("appData"),
    buildPath: path.join(__dirname, "build"),
    customReplayFolderPath: path.join(userDataPath, "Replays"),
    dolphinIniPath: path.join(userPath, "Config", "Dolphin.ini"),
    extractedAppImagePath: path.join(userDataPath, "slippi-appimage"),
    copiedSysPath: path.join(netplayPath, "Sys"),
    netplayPath,
    slippiLauncherPath: path.join(app.getPath("appData"), "Slippi Launcher"),
    sysGeckoPath: path.join(netplayPath, "Sys", "GameSettings", "GALE01r2.ini"),
    userDataPath,
    userGeckoPath: path.join(userPath, "GameSettings", "GALE01.ini"),
    userPath,
  };
}

function startLocalServer(done) {
  localServerApp.use(express.json({ limit: "100mb" }));
  localServerApp.use(cors());
  localServerApp.use(express.static(getPaths().buildPath));

  localServer = localServerApp.listen(PORT, () => {
    console.log("Server started on port", PORT);
    done();
  });
}

function createWindow() {
  const mainWindow = new BrowserWindow({
    width: 900,
    height: 900,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  mainWindow.loadURL(`http://localhost:${PORT}`);
}

function readIniValue(contents, keys) {
  const wantedKeys = new Set(keys.map((key) => key.toLowerCase()));
  const lines = contents.split(/\r?\n/);

  for (const line of lines) {
    const match = line.match(/^\s*([^=]+?)\s*=\s*(.*?)\s*$/);
    if (match && wantedKeys.has(match[1].trim().toLowerCase()) && match[2]) {
      return match[2];
    }
  }

  return null;
}

function readFallbackIniLine(contents, lineIndex) {
  const line = contents.split(/\r?\n/)[lineIndex];
  if (!line) {
    return null;
  }

  const equalsIndex = line.indexOf("=");
  return equalsIndex === -1 ? line.trim() : line.slice(equalsIndex + 1).trim();
}

async function getIsoPath(dolphinIniPath) {
  const contents = await fs.readFile(dolphinIniPath, "utf8");
  const isoPath =
    readIniValue(contents, ["LastFilename", "DefaultISO", "ISOPath0"]) ||
    readFallbackIniLine(contents, 3);

  if (!isoPath) {
    throw new Error(`Could not find the Melee ISO path in ${dolphinIniPath}`);
  }

  return resolveGameImagePath(isoPath);
}

function isGameImagePath(filePath) {
  return [".iso", ".gcm", ".rvz", ".wbfs"].includes(path.extname(filePath).toLowerCase());
}

async function resolveGameImagePath(filePath) {
  const stats = await fs.stat(filePath);

  if (stats.isFile() && isGameImagePath(filePath)) {
    return filePath;
  }

  if (!stats.isDirectory()) {
    throw new Error(`Configured ISO path is not a supported game image: ${filePath}`);
  }

  const gameImagePath = await findFile(
    filePath,
    (entry) => entry.isFile() && isGameImagePath(entry.name),
    3,
  );

  if (!gameImagePath) {
    throw new Error(`No GameCube/Wii game image was found in ${filePath}`);
  }

  return gameImagePath;
}

async function upsertIniSectionValue(filePath, section, key, value) {
  const contents = await fs.readFile(filePath, "utf8");
  const lines = contents.split(/\r?\n/);
  const sectionPattern = new RegExp(`^\\s*\\[${section}\\]\\s*$`, "i");
  const anySectionPattern = /^\s*\[[^\]]+\]\s*$/;
  const keyPattern = new RegExp(`^\\s*${key}\\s*=`, "i");
  const nextLine = `${key} = ${value}`;
  let sectionIndex = lines.findIndex((line) => sectionPattern.test(line));

  if (sectionIndex === -1) {
    lines.push(`[${section}]`, nextLine);
    await fs.writeFile(filePath, lines.join("\n"), "utf8");
    return;
  }

  let insertIndex = lines.length;
  for (let i = sectionIndex + 1; i < lines.length; i += 1) {
    if (anySectionPattern.test(lines[i])) {
      insertIndex = i;
      break;
    }

    if (keyPattern.test(lines[i])) {
      lines[i] = nextLine;
      await fs.writeFile(filePath, lines.join("\n"), "utf8");
      return;
    }
  }

  lines.splice(insertIndex, 0, nextLine);
  await fs.writeFile(filePath, lines.join("\n"), "utf8");
}

function getPlatformDolphinCandidates(netplayPath) {
  if (process.platform === "win32") {
    return [path.join(netplayPath, "Slippi Dolphin.exe")];
  }

  if (process.platform === "darwin") {
    return [
      path.join(netplayPath, "Slippi Dolphin.app", "Contents", "MacOS", "Slippi Dolphin"),
      path.join(netplayPath, "Slippi Dolphin"),
      path.join(netplayPath, "Dolphin.app", "Contents", "MacOS", "Dolphin"),
    ];
  }

  return [
    path.join(netplayPath, "Slippi Dolphin"),
    path.join(netplayPath, "slippi-dolphin"),
    path.join(netplayPath, "dolphin-emu"),
    path.join(netplayPath, "Slippi_Dolphin-x86_64.AppImage"),
    path.join(netplayPath, "AppRun"),
  ];
}

async function findFile(root, predicate, maxDepth = 4) {
  async function visit(directory, depth) {
    if (depth > maxDepth) {
      return null;
    }

    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return null;
    }

    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name);
      if (predicate(entry, entryPath)) {
        return entryPath;
      }
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const foundPath = await visit(path.join(directory, entry.name), depth + 1);
        if (foundPath) {
          return foundPath;
        }
      }
    }

    return null;
  }

  return visit(root, 0);
}

async function resolveDolphinPath(netplayPath) {
  const candidates = getPlatformDolphinCandidates(netplayPath);

  for (const candidate of candidates) {
    if (await fs.pathExists(candidate)) {
      return candidate;
    }
  }

  const foundPath = await findFile(netplayPath, (entry, entryPath) => {
    if (process.platform === "win32") {
      return entry.isFile() && entry.name.toLowerCase() === "slippi dolphin.exe";
    }

    if (process.platform === "darwin") {
      return (
        entry.isFile() &&
        entryPath.includes(`${path.sep}Contents${path.sep}MacOS${path.sep}`) &&
        /dolphin/i.test(entry.name)
      );
    }

    return entry.isFile() && (/dolphin/i.test(entry.name) || /\.appimage$/i.test(entry.name));
  });

  if (!foundPath) {
    throw new Error(`Could not find Slippi Dolphin in ${netplayPath}`);
  }

  return foundPath;
}

async function prepareDolphinExecutable(dolphinPath, netplayPath, extractedAppImagePath) {
  if (process.platform !== "linux" || !/\.appimage$/i.test(dolphinPath)) {
    return {
      dolphinPath,
      dolphinSysPath: path.join(netplayPath, "Sys"),
    };
  }

  const extractedAppImageName = path.basename(dolphinPath).replace(/[^a-z0-9._-]/gi, "_");
  const sourceExtractPath = path.join(extractedAppImagePath, extractedAppImageName);
  const extractedDolphinPath = path.join(
    sourceExtractPath,
    "squashfs-root",
    "usr",
    "bin",
    "dolphin-emu",
  );

  if (!(await fs.pathExists(extractedDolphinPath))) {
    await fs.emptyDir(sourceExtractPath);
    await execFileAsync(dolphinPath, ["--appimage-extract"], {
      cwd: sourceExtractPath,
      maxBuffer: 1024 * 1024 * 100,
    });
  }

  if (!(await fs.pathExists(extractedDolphinPath))) {
    throw new Error(`Could not extract Slippi Dolphin from ${dolphinPath}`);
  }

  await fs.chmod(extractedDolphinPath, 0o755);
  return {
    dolphinPath: extractedDolphinPath,
    dolphinSysPath: path.join(sourceExtractPath, "squashfs-root", "usr", "bin", "Sys"),
  };
}

async function cleanDolphinSysPath(sysPath) {
  await fs.remove(path.join(sysPath, "Slippi", "InjectionLists"));

  const gameSettingsPath = path.join(sysPath, "GameSettings");
  if (!(await fs.pathExists(gameSettingsPath))) {
    return;
  }

  const entries = await fs.readdir(gameSettingsPath, { withFileTypes: true });
  await Promise.all(entries.map((entry) => fs.remove(path.join(gameSettingsPath, entry.name))));
}

async function copyCleanUserDirectory(sourceUserPath, destinationUserPath) {
  const configPath = path.join(destinationUserPath, "Config");
  await fs.emptyDir(destinationUserPath);
  await fs.ensureDir(configPath);

  await Promise.all(
    USER_CONFIG_FILES.map(async (configFile) => {
      const sourcePath = path.join(sourceUserPath, "Config", configFile);
      if (await fs.pathExists(sourcePath)) {
        await fs.copy(sourcePath, path.join(configPath, configFile));
      }
    }),
  );
}

async function pathExistsWithDolphinIni(userPath) {
  return (await fs.pathExists(path.join(userPath, "Config", "Dolphin.ini"))) ? userPath : null;
}

async function resolveSlippiInstall(paths) {
  const launcherCandidates = [
    path.join(paths.slippiLauncherPath, "netplay-beta"),
    path.join(paths.slippiLauncherPath, "netplay"),
  ];

  for (const launcherPath of launcherCandidates) {
    if (!(await fs.pathExists(launcherPath))) {
      continue;
    }

    const userCandidates = [
      path.join(paths.appDataPath, "slippi-dolphin", "netplay-beta"),
      path.join(paths.appDataPath, "slippi-dolphin", "netplay"),
      path.join(paths.appDataPath, "SlippiOnline"),
    ];
    const bundledUserPath =
      (await pathExistsWithDolphinIni(path.join(launcherPath, "User"))) ||
      (await pathExistsWithDolphinIni(launcherPath));
    const externalUserPath = await firstExistingPath(userCandidates, pathExistsWithDolphinIni);

    return {
      launcherPath,
      userPath: bundledUserPath || externalUserPath,
    };
  }

  return null;
}

async function firstExistingPath(candidates, predicate) {
  for (const candidate of candidates) {
    const foundPath = await predicate(candidate);
    if (foundPath) {
      return foundPath;
    }
  }

  return null;
}

async function prepareSlippiRuntime() {
  const paths = getPaths();
  const slippiInstall = await resolveSlippiInstall(paths);

  if (!slippiInstall) {
    throw new Error(
      `Slippi Launcher netplay files were not found in ${paths.slippiLauncherPath}. Install Slippi Launcher from ${SLIPPI_DOWNLOAD_URL}, then open it once so it can create its netplay files.`,
    );
  }

  if (!slippiInstall.userPath) {
    throw new Error(
      `Slippi Dolphin config was not found. Open Slippi Launcher and start Slippi Dolphin once, then restart Melee Chess.`,
    );
  }

  await fs.emptyDir(paths.netplayPath);
  await fs.copy(slippiInstall.launcherPath, paths.netplayPath);
  await copyCleanUserDirectory(slippiInstall.userPath, paths.userPath);
  await fs.ensureDir(paths.customReplayFolderPath);

  const isoPath = await getIsoPath(paths.dolphinIniPath);
  const { dolphinPath, dolphinSysPath } = await prepareDolphinExecutable(
    await resolveDolphinPath(paths.netplayPath),
    paths.netplayPath,
    paths.extractedAppImagePath,
  );
  const sysPaths = [...new Set([paths.copiedSysPath, dolphinSysPath])];
  await Promise.all(sysPaths.map((sysPath) => cleanDolphinSysPath(sysPath)));
  await upsertIniSectionValue(paths.dolphinIniPath, "General", "LastFilename", isoPath);
  await upsertIniSectionValue(paths.dolphinIniPath, "Core", "HLE_BS2", "False");
  await upsertIniSectionValue(paths.dolphinIniPath, "Core", "SlippiSaveReplays", "True");
  await upsertIniSectionValue(paths.dolphinIniPath, "Core", "SlippiReplayDir", paths.customReplayFolderPath);
  await upsertIniSectionValue(paths.dolphinIniPath, "Core", "SlippiReplayMonthFolders", "False");
  await upsertIniSectionValue(paths.dolphinIniPath, "Core", "SlippiJukeboxEnabled", "False");
  await upsertIniSectionValue(paths.dolphinIniPath, "Core", "SIDevice1", "6");

  return {
    ...paths,
    dolphinPath,
    dolphinSysGeckoPath: path.join(dolphinSysPath, "GameSettings", "GALE01r2.ini"),
    isoPath,
  };
}

async function getRuntime() {
  if (!setupPromise) {
    setupPromise = prepareSlippiRuntime();
  }

  return setupPromise;
}

async function promptForSlippiInstallIfNeeded() {
  const paths = getPaths();
  const slippiInstall = await resolveSlippiInstall(paths);
  if (slippiInstall?.userPath) {
    return;
  }

  const { response } = await dialog.showMessageBox({
    type: "warning",
    buttons: ["Download Slippi", "Not now"],
    defaultId: 0,
    cancelId: 1,
    title: "Slippi Launcher Required",
    message: "Slippi Launcher is not installed or is missing Dolphin config files.",
    detail:
      "Melee Chess needs Slippi Launcher to provide Slippi Dolphin and netplay configuration files. Install Slippi Launcher, open Slippi Dolphin once, then restart Melee Chess.",
  });

  if (response === 0) {
    await shell.openExternal(SLIPPI_DOWNLOAD_URL);
  }
}

async function writeGecko(configString) {
  const { dolphinSysGeckoPath, sysGeckoPath, userGeckoPath } = await getRuntime();
  const geckoPaths = [...new Set([sysGeckoPath, dolphinSysGeckoPath, userGeckoPath])];

  await Promise.all(
    geckoPaths.map(async (geckoPath) => {
      await fs.ensureDir(path.dirname(geckoPath));
      await fs.writeFile(geckoPath, configString, "utf8");
    }),
  );
}

async function startDolphin() {
  const { dolphinPath, isoPath, netplayPath, userDataPath, userPath } = await getRuntime();

  dolphin = execFile(
    dolphinPath,
    ["--batch", "--exec", isoPath, "--user", userPath],
    { cwd: userDataPath, encoding: "utf8" },
    (err) => {
      if (err) {
        console.error("Error running Slippi Dolphin:", err);
      }
    },
  );

  console.log("Started Slippi Dolphin from", dolphinPath, "with netplay folder", netplayPath);
}

async function watchGameResult() {
  const { customReplayFolderPath } = await getRuntime();

  return new Promise((resolve, reject) => {
    const watcher = chokidar.watch(customReplayFolderPath, {
      depth: 0,
      ignoreInitial: true,
      persistent: true,
      usePolling: process.platform === "linux",
    });

    let game = null;

    watcher.on("error", reject);
    watcher.on("add", handleReplayChange);
    watcher.on("change", handleReplayChange);

    function handleReplayChange(replayPath) {
      if (path.extname(replayPath).toLowerCase() !== ".slp") {
        return;
      }

      if (!game) {
        game = new SlippiGame(replayPath, { processOnTheFly: true });
        console.log("New slp file:", replayPath);
      }

      const gameEnd = game.getGameEnd();
      if (!gameEnd) {
        return;
      }

      if (dolphin) {
        dolphin.kill();
      }

      const lastFrame = game.getLatestFrame();
      const winnerData = {};

      if (gameEnd.gameEndMethod !== 7) {
        for (const port of gameEnd.placements) {
          if (port.position === 0) {
            winnerData.winner = port.playerIndex;
          }
        }
      } else {
        winnerData.winner = gameEnd.lrasInitiatorIndex !== 0 ? 0 : 1;
      }

      winnerData.stocks = lastFrame.players[winnerData.winner].post.stocksRemaining;
      winnerData.damage = Math.floor(lastFrame.players[winnerData.winner].post.percent);
      game = null;

      watcher.close().then(() => resolve(winnerData), reject);
    }
  });
}

app
  .whenReady()
  .then(() => {
    ipcMain.handle("write-gecko", (event, configString) => writeGecko(configString));
    ipcMain.handle("start-dolphin", () => startDolphin());
    ipcMain.handle("watch-game-result", () => watchGameResult());

    startLocalServer(createWindow);
    promptForSlippiInstallIfNeeded().catch((err) => console.error(err));

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  })
  .catch((err) => console.error(err));

app.on("window-all-closed", () => {
  if (localServer) {
    localServer.close();
  }

  if (process.platform !== "darwin") {
    app.quit();
  }
});
