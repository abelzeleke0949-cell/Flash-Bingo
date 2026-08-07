const { io } = require('socket.io-client');

const socket = io('http://localhost:3000');

socket.on('connect', () => {
    console.log('Connected to server with ID:', socket.id);
    
    // Join room 10
    socket.emit('joinRoom', 10);
    
    setTimeout(() => {
        console.log('Emitting reserve-card...');
        socket.emit('reserve-card', { cardNum: 5, stake: 10, userId: 'test-user-123' });
    }, 1000);
    
    setTimeout(() => {
        console.log('Disconnecting...');
        socket.disconnect();
        process.exit(0);
    }, 3000);
});

socket.on('gameState', (state) => {
    console.log('Received gameState, takenCards:', state.takenCards);
});
