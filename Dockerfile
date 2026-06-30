FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY checkStock.js ./

USER node

CMD ["node", "checkStock.js"]
