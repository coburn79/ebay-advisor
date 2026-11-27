#!/bin/bash
# Double-click this file to launch eBay Advisor
cd "$(dirname "$0")"
"./node_modules/electron/dist/Electron.app/Contents/MacOS/Electron" .
