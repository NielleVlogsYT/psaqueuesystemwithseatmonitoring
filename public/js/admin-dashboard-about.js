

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
            const iconColor = type === 'mission' ? '#ef4444' : 
                            type === 'vision' ? '#3b82f6' : 
                            type === 'qualityPolicy' ? '#f59e0b' : 
                            type === 'integrity' ? '#06b6d4' : 
                            type === 'service' ? '#8b5cf6' : 
                            type === 'adaptability' ? '#10b981' : 
                            type === 'PSAlogo' ? '#f97316' : '#ef4444';
            
            modalPayload.innerHTML = `
                <div style="margin-bottom: 8px;">
                    ${iconMarkup}
                </div>
                <h3 style="color: #ffffff; font-weight: 700; font-size: 1.5rem; margin-bottom: 12px;">${data.title}</h3>
                <p style="color: #cbd5e1; margin: 0; font-size: 0.95rem; line-height: 1.85;">${data.text}</p>
            `;
            
            const iconEl = modalPayload.querySelector('i');
            if (iconEl) {
                iconEl.style.width = '66px';
                iconEl.style.height = '66px';
                iconEl.style.borderRadius = '50%';
                iconEl.style.background = type === 'mission' ? 'rgba(239, 68, 68, 0.15)' : 
                                        type === 'vision' ? 'rgba(59, 130, 246, 0.15)' :
                                        type === 'qualityPolicy' ? 'rgba(245, 158, 11, 0.15)' :
                                        type === 'integrity' ? 'rgba(6, 182, 212, 0.15)' :
                                        type === 'service' ? 'rgba(139, 92, 246, 0.15)' :
                                        type === 'adaptability' ? 'rgba(16, 185, 129, 0.15)' :
                                        type === 'PSAlogo' ? 'rgba(249, 115, 22, 0.15)' : 'rgba(239, 68, 68, 0.15)';
                iconEl.style.color = iconColor;
                iconEl.style.display = 'inline-flex';
                iconEl.style.alignItems = 'center';
                iconEl.style.justifyContent = 'center';
                iconEl.style.fontSize = '2rem';
                iconEl.style.margin = '0 auto';
            }
            
            modalOverlay.classList.add('active');
        }
    });
});

closeModalBtn.addEventListener('click', () => modalOverlay.classList.remove('active'));

modalOverlay.addEventListener('click', (e) => {
    if (e.target === modalOverlay) modalOverlay.classList.remove('active');
});

