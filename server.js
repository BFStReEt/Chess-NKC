const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Chess } = require("chess.js");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, "public")));
app.use("/vendor/jquery", express.static(path.join(__dirname, "node_modules", "jquery", "dist")));
app.use("/vendor/jquery-ui", express.static(path.join(__dirname, "node_modules", "jquery-ui-dist")));
app.use("/vendor/chessboardjs", express.static(path.join(__dirname, "node_modules", "chessboardjs", "www")));

// rooms: roomId -> { chess, players: { white: socketId|null, black: socketId|null|string }, mode, bot }
const rooms = new Map();

function getOrCreateRoom(roomId) {
    if (!rooms.has(roomId)) {
        rooms.set(roomId, {
            chess: new Chess(),
            players: { white: null, black: null },
            mode: "human",
            bot: null,
            botMoving: false,
        });
    }
    return rooms.get(roomId);
}

function assignColor(room, socketId) {
    const { players } = room;
    if (!players.white) {
        players.white = socketId;
        return "w";
    }
    if (!players.black) {
        if (room.bot && room.bot.color === "b") {
            return "spectator";
        }
        players.black = socketId;
        return "b";
    }
    if (players.black === "bot") {
        return "spectator";
    }
    return "spectator";
}

function roomState(roomId) {
    const room = rooms.get(roomId);
    if (!room) return null;
    return {
        fen: room.chess.fen(),
        turn: room.chess.turn(),
        isGameOver: room.chess.isGameOver(),
        isCheck: room.chess.inCheck(),
        result: room.chess.isGameOver()
            ? {
                isCheckmate: room.chess.isCheckmate(),
                isStalemate: room.chess.isStalemate(),
                isDraw: room.chess.isDraw(),
                isThreefold: room.chess.isThreefoldRepetition(),
                isInsufficient: room.chess.isInsufficientMaterial(),
            }
            : null,
        players: room.players,
        mode: room.mode,
        bot: room.bot,
    };
}

function configureRoomMode(room, mode, botLevel) {
    if (mode === "bot") {
        const level = ["easy", "medium", "hard"].includes(botLevel) ? botLevel : "easy";
        room.mode = "bot";
        room.bot = { color: "b", level };
        room.players.black = "bot";
        return;
    }

    room.mode = "human";
    room.bot = null;
    if (room.players.black === "bot") {
        room.players.black = null;
    }
}

function evaluateBoard(chess, botColor) {
    if (chess.isCheckmate()) {
        return chess.turn() === botColor ? -99999 : 99999;
    }
    if (chess.isDraw() || chess.isStalemate() || chess.isInsufficientMaterial()) {
        return 0;
    }

    const values = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
    let score = 0;
    const board = chess.board();
    for (const row of board) {
        for (const piece of row) {
            if (!piece) continue;
            const value = values[piece.type] || 0;
            score += piece.color === "w" ? value : -value;
        }
    }
    return botColor === "w" ? score : -score;
}

function pickBotMove(room) {
    const chess = room.chess;
    const moves = chess.moves({ verbose: true });
    if (moves.length === 0) return null;

    const level = room.bot?.level || "easy";
    if (level === "easy") {
        return moves[Math.floor(Math.random() * moves.length)];
    }

    if (level === "medium") {
        const captures = moves.filter((m) => m.captured);
        if (captures.length) return captures[Math.floor(Math.random() * captures.length)];
        const checks = moves.filter((m) => m.san && m.san.includes("+"));
        if (checks.length) return checks[Math.floor(Math.random() * checks.length)];
        return moves[Math.floor(Math.random() * moves.length)];
    }

    const botColor = room.bot?.color || "b";
    const maxDepth = 3;

    function search(depth) {
        if (depth === 0 || chess.isGameOver()) {
            return evaluateBoard(chess, botColor);
        }

        const nextMoves = chess.moves({ verbose: true });
        const maximizing = chess.turn() === botColor;
        let best = maximizing ? -Infinity : Infinity;

        for (const move of nextMoves) {
            chess.move(move);
            const score = search(depth - 1);
            chess.undo();

            if (maximizing) {
                if (score > best) best = score;
            } else {
                if (score < best) best = score;
            }
        }
        return best;
    }

    let bestMove = moves[0];
    let bestScore = -Infinity;
    for (const move of moves) {
        chess.move(move);
        const score = search(maxDepth - 1);
        chess.undo();
        if (score > bestScore) {
            bestScore = score;
            bestMove = move;
        }
    }
    return bestMove;
}

function shouldBotMove(room) {
    return room.bot && !room.chess.isGameOver() && room.chess.turn() === room.bot.color;
}

function scheduleBotMove(roomId) {
    const room = rooms.get(roomId);
    if (!room || room.botMoving) return;
    if (!shouldBotMove(room)) return;

    room.botMoving = true;
    setTimeout(() => {
        try {
            if (!shouldBotMove(room)) return;
            const move = pickBotMove(room);
            if (!move) return;
            room.chess.move(move);
            io.to(roomId).emit("move_made", { move, state: roomState(roomId) });
        } finally {
            room.botMoving = false;
            if (shouldBotMove(room)) scheduleBotMove(roomId);
        }
    }, 350);
}

io.on("connection", (socket) => {
    console.log("[server] connected:", socket.id);

    socket.on("join_room", ({ roomId, mode, botLevel }) => {
        console.log("[server] join_room:", roomId, "from", socket.id);

        if (!roomId || typeof roomId !== "string") return;

        const room = getOrCreateRoom(roomId);
        socket.join(roomId);

        if (!room.players.white && !room.players.black) {
            configureRoomMode(room, mode, botLevel);
        } else if (room.bot && room.players.black !== "bot") {
            room.players.black = "bot";
        }

        const color = assignColor(room, socket.id);
        socket.data.roomId = roomId;
        socket.data.color = color;

        socket.emit("joined", { roomId, color, state: roomState(roomId) });
        io.to(roomId).emit("room_update", { state: roomState(roomId) });

        scheduleBotMove(roomId);
    });

    socket.on("make_move", ({ from, to, promotion }) => {
        const roomId = socket.data.roomId;
        const color = socket.data.color;
        if (!roomId || (color !== "w" && color !== "b")) return;

        const room = rooms.get(roomId);
        if (!room) return;

        if (room.chess.turn() !== color) {
            socket.emit("move_rejected", { reason: "Not your turn" });
            return;
        }

        const mustBe = color === "w" ? room.players.white : room.players.black;
        if (mustBe !== socket.id) {
            socket.emit("move_rejected", { reason: "Not assigned to this color" });
            return;
        }
        let move;
        try {
            move = room.chess.move({
                from,
                to,
                promotion: promotion || "q",
            });
        } catch (err) {
            socket.emit("move_rejected", { reason: "Illegal move" });
            return;
        }

        if (!move) {
            socket.emit("move_rejected", { reason: "Illegal move" });
            return;
        }

        io.to(roomId).emit("move_made", { move, state: roomState(roomId) });
        scheduleBotMove(roomId);
    });

    socket.on("chat_message", ({ text }) => {
        const roomId = socket.data.roomId;
        if (!roomId) return;
        if (typeof text !== "string") return;

        const trimmed = text.trim();
        if (!trimmed) return;

        const message = {
            id: socket.id,
            text: trimmed.slice(0, 200),
            color: socket.data.color || "spectator",
            ts: Date.now(),
        };

        io.to(roomId).emit("chat_message", message);
    });

    socket.on("reset_game", () => {
        const roomId = socket.data.roomId;
        if (!roomId) return;

        const room = rooms.get(roomId);
        if (!room) return;

        if (socket.id !== room.players.white && socket.id !== room.players.black) return;

        room.chess.reset();
        io.to(roomId).emit("room_update", { state: roomState(roomId) });
        scheduleBotMove(roomId);
    });

    socket.on("disconnect", () => {
        console.log("[server] disconnected:", socket.id);

        const roomId = socket.data.roomId;
        if (!roomId) return;

        const room = rooms.get(roomId);
        if (!room) return;

        if (room.players.white === socket.id) room.players.white = null;
        if (room.players.black === socket.id) room.players.black = null;

        io.to(roomId).emit("room_update", { state: roomState(roomId) });

        const roomSockets = io.sockets.adapter.rooms.get(roomId);
        if (!roomSockets || roomSockets.size === 0) {
            rooms.delete(roomId);
        }
    });
});

server.listen(3000, () => {
    console.log("Chess realtime running: http://localhost:3000");
});
