// Find the HTML elements that hold the cards and status text.
const game = document.getElementById("game");
const status = document.getElementById("status");
const restartButton = document.getElementById("restart");

// Each emoji appears twice to make one matching pair.
// There are 13 pairs and 26 cards in total.
const cards = [
    "🍎", "🍎", "🍋", "🍋", "🍇", "🍇", "🍓", "🍓",
    "🍉", "🍉", "🥝", "🥝", "🍑", "🍑", "🍒", "🍒",
    "🥕", "🥕", "🌽", "🌽", "🍊", "🍊", "🍍", "🍍",
    "🥥", "🥥"
];

let firstCard = null;
let lockCards = false;
let matches = 0;

// Shuffle the cards before placing them on the page.
function shuffle(array) {
    return array.sort(() => Math.random() - 0.5);
}

// Create and display all cards.
function startGame() {
    game.innerHTML = "";
    status.textContent = "Find all the pairs";
    firstCard = null;
    lockCards = false;
    matches = 0;

    shuffle(cards);

    cards.forEach((symbol) => {
        const button = document.createElement("button");
        button.className = "card";
        button.dataset.symbol = symbol;
        button.textContent = "🍃";

        button.addEventListener("click", () => flipCard(button));
        game.appendChild(button);
    });
}

// Turn over a card and check for a match.
function flipCard(card) {
    // Ignore cards that are already open or while two cards are being checked.
    if (lockCards || card.classList.contains("open") || card.classList.contains("matched")) {
        return;
    }

    card.classList.add("open");
    card.textContent = card.dataset.symbol;

    // This is the first card selected.
    if (firstCard === null) {
        firstCard = card;
        return;
    }

    // Compare the two selected cards.
    if (firstCard.dataset.symbol === card.dataset.symbol) {
        firstCard.classList.add("matched");
        card.classList.add("matched");
        firstCard = null;
        matches++;

        if (matches === cards.length / 2) {
            status.textContent = "You found every pair!";
        }
    } else {
        // Hide both cards again after a short pause.
        lockCards = true;
        setTimeout(() => {
            firstCard.textContent = "🍃";
            card.textContent = "🍃";
            firstCard.classList.remove("open");
            card.classList.remove("open");
            firstCard = null;
            lockCards = false;
        }, 700);
    }
}

restartButton.addEventListener("click", startGame);
startGame();
