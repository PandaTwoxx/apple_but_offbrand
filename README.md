Proxy Server Setup InstructionsThis document outlines the steps required to set up and run the Node.js server (server.js).PrerequisitesYou must have Node.js and npm (or yarn/pnpm) installed on your system.Step 1: Create Project StructureCreate a new directory for your project (e.g., hybrid-server).Inside this directory, save the server.js file.Create a new folder named static inside the project directory.Save the local.html file inside the newly created static folder.Your final structure should look like this:hybrid-server/
├── server.js
├── setup.md
└── static/
    └── local.html
Step 2: Install DependenciesOpen your terminal in the hybrid-server directory and run the following command to install the required Express framework:npm init -y
npm install express
Step 3: Run the ServerExecute the server.js file using Node:node server.js
Step 4: Test the ServerThe server will log that it is running on http://localhost:3000.Test Local Content: Open http://localhost:3000/local in your browser.Result: The server finds static/local.html and serves the content locally.Test Proxy Content: Open http://localhost:3000/mac in your browser.Result: The server checks for static/mac.html, doesn't find it, and fetches the page from https://www.apple.com/mac instead.