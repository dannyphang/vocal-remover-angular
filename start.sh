#!/bin/bash
# SONIX Angular Launch Script

PORT_BACKEND=8000
PORT_FRONTEND=4200
DIRECTORY="/Users/dannyphang/.gemini/antigravity/scratch/vocal-remover-angular"

echo "================================================="
echo "   SONIX // REAL-TIME VOCAL REMOVER (ANGULAR)    "
echo "================================================="
echo "Starting local Node.js Backend API Server (Nodemon)..."
# Kill any lingering process on port 8000
kill -9 $(lsof -t -i:$PORT_BACKEND) 2>/dev/null || true
sleep 0.5

# Start backend server in the background using nodemon!
npx nodemon "$DIRECTORY/server.js" > /dev/null 2>&1 &
BACKEND_PID=$!
echo "Backend API Server started with Nodemon! (Port $PORT_BACKEND)"

echo "Starting Angular Frontend Dev Server..."
# Open browser to the Angular frontend after a brief delay
if [[ "$OSTYPE" == "darwin"* ]]; then
    (sleep 4 && open "http://localhost:$PORT_FRONTEND") &
elif [[ "$OSTYPE" == "linux-gnu"* ]]; then
    (sleep 4 && xdg-open "http://localhost:$PORT_FRONTEND") &
fi

# Run Angular dev server in the foreground
npx ng serve --port $PORT_FRONTEND

# Cleanup backend process on exit
cleanup() {
    echo "Stopping backend API Server..."
    kill -9 $BACKEND_PID 2>/dev/null || true
    exit 0
}
trap cleanup SIGINT SIGTERM
