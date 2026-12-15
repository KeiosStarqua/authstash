default:
    @just --list

build:
    npm install
    npm run build

install: build
    npm link

uninstall:
    npm unlink -g grok-auth
