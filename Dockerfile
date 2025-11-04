# Use a lightweight Node.js base image
FROM node:20-alpine

# Set the working directory inside the container
WORKDIR /app

# Copy package.json and package-lock.json (if present) to install dependencies
COPY package*.json ./

# Install application dependencies, including native bindings for better-sqlite3
RUN npm install --production

# Copy the rest of the application code
# This includes s3_server.js and the test files
COPY . .

# Expose the application port (matching the default PORT in .env)
EXPOSE 9000

# The default command to run the server
CMD ["node", "s3_server.js"]
