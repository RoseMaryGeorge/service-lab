# Tiny image: node alpine, prod deps only. ~60 MB, one image for all 3 roles.
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
EXPOSE 8080
CMD ["node", "server.js"]
