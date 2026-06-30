const { app, BrowserWindow } = require('electron');
const path = require('path');
const { fork } = require('child_process');
const net = require('net');

let mainWindow;
let serverProcess;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, () => {
      const port = server.address().port;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

async function createWindow() {
  try {
    const port = await findFreePort();
    console.log(`[Electron] Found free port: ${port}`);

    // Start the existing Node.js server as a background process
    serverProcess = fork(path.join(__dirname, 'server.js'), [], {
      env: { ...process.env, PORT: port },
      stdio: 'pipe' // Capture stdout/stderr if needed
    });

    serverProcess.stdout.on('data', (data) => console.log(`[Server]: ${data}`));
    serverProcess.stderr.on('data', (data) => console.error(`[Server Error]: ${data}`));

    // Wait a brief moment for the server to start listening
    setTimeout(() => {
      mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        title: "Sonix Vocal Remover",
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true
        },
        icon: path.join(__dirname, 'public/favicon.ico')
      });

      // Load the frontend served by the local backend server
      mainWindow.loadURL(`http://localhost:${port}`);
      
      mainWindow.on('closed', () => {
        mainWindow = null;
      });
    }, 1500);

  } catch (error) {
    console.error("Failed to start:", error);
  }
}

app.on('ready', createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  }
});

app.on('quit', () => {
  if (serverProcess) {
    serverProcess.kill();
  }
});
