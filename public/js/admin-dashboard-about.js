

const contentDatabase = {
    mission: {
        icon: "fa-bullseye",
        title: "Our Mission",
        text: "We provide statistics, civil registration, and identification services for sustainable, innovative, and inclusive development."
    },
    vision: {
        icon: "fa-eye",
        title: "Our Vision",
        text: "Global leader of dynamic and transformative statistics, civil registration, and identification services."
    },
    integrity: {
        icon: "fa-shield-alt",
        title: "Integrity",
        text: "We observe at all times the highest standards of ethics, conduct, and professionalism. We treat our data stacks with total confidentiality and ensure public records stay shielded from external compromises."
    },
    service: {
        icon: "fa-award",
        title: "Service Excellence",
        text: "We commit to deliver high-quality, accurate, and timely statistics and civil registration services. Every interaction is designed to optimize consumer wait times and generate accessible user structures."
    },
    adaptability: {
        icon: "fa-sync-alt",
        title: "Adaptability",
        text: "We continuously innovate and adapt to the changing needs of our stakeholders and technology. Embracing modern web interfaces allows our platform infrastructure to fluidly transition across dynamic systemic requirements."
    },
    qualityPolicy: {
        icon: "fa-certificate",
        title: "Quality Policy",
        text: `<p>We, the Philippine Statistics Authority, commit to deliver relevant and reliable statistics, efficient civil registration services and inclusive identification system to our clients and stakeholders.</p><br>
               <p>We adhere to the United Nations Fundamental Principles of Official Statistics in the production of quality general-purpose statistics.</p><br>
               <p>We commit to deliver efficient civil registration services and inclusive identification system in accordance with the laws, rules and regulations, and other statutory requirements.</p><br>
               <p>We endeavor to live by the established core values and corporate personality of PSA and adopt the appropriate technology in the development of our products and delivery of services to ensure customer satisfaction.</p><br>
               <p>We commit to continually improve the effectiveness of our Quality Management System towards equitable development for improved quality of life for all.</p>`
    },
    PSAlogo: {
        iconHtml: '<img src="/res/PSA.png" alt="PSA logo" class="modal-logo-icon">',
        title: "The PSA Logo and Its Meaning",
        text: `<p>Two main elements in the logo.</p><br>
               <h3>1. Three Curved Arrows</h3>
               <p>The three arrows symbolize the PSA’s three main pillars: being solid, responsive, and world-class. Colored red, yellow, and blue, they represent the Philippine flag and PSA’s role as the national statistical agency. Their connected structure signifies unity and strength, while their upward direction reflects progress, dynamism, and responsiveness in achieving economic and social development.</p><br>
               <h3>2. Sphere and Grid (Globe)</h3>
               <p>Represent the PSA’s adherence to the United Nations Fundamental Principles of Official Statistics and commitment to international conventions and standards. It also represents the PSA’s participation in the global statistical community, mirroring its vision of being world-class.</p>`
    }
};

const modalOverlay = document.getElementById('globalModalOverlay');
const modalPayload = document.getElementById('modal-payload-space');
const closeModalBtn = document.getElementById('closeModalBtn');

document.querySelectorAll('.clickable-action-card').forEach(card => {
    card.addEventListener('click', () => {
        const type = card.getAttribute('data-modal-type');
        const data = contentDatabase[type];

        if (data) {
            const iconMarkup = data.iconHtml || `<i class="fas ${data.icon}"></i>`;
            modalPayload.innerHTML = `
                ${data.iconHtml ? iconMarkup : `<div class="modal-icon">${iconMarkup}</div>`}
                <h3 class="modal-title">${data.title}</h3>
                <div class="modal-text">${data.text}</div>
            `;

            modalOverlay.classList.add('active');
            closeModalBtn.focus();
        }
    });
    card.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        card.click();
    });
});

closeModalBtn.addEventListener('click', () => modalOverlay.classList.remove('active'));

modalOverlay.addEventListener('click', (e) => {
    if (e.target === modalOverlay) modalOverlay.classList.remove('active');
});

