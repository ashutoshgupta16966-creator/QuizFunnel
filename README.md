
# QuizFunnel - AI-Powered Quiz Platform

An interactive, responsive, and full-stack web application built for real-time quiz assessments—featuring level-based breakdowns, smooth UI/UX animations, and detailed performance tracking.

> **Live Usage:** Successfully deployed and used in a live college event with **40 students** participating simultaneously.

## ✨ Features

- **⚡ Interactive Quiz Flow:** Smooth horizontal/vertical transitions, micro-interactions, and responsive design (PWA-ready).
- **🤖 Dynamic Question Generation:** AI-assisted logic to serve fresh questions tailored by difficulty level.
- **📊 Performance Analytics:** Detailed attempt history modal with scores, accuracy %, time breakdown, and level summaries.
- **🔌 Real-Time Support:** WebSocket handlers (`socket/`) for live event and assessment workflows.
- **🔒 Secure Architecture:** Environment variable protection for API keys and database credentials using `.env`.

## 🛠️ Tech Stack

- **Frontend:** React.js (Vite), Tailwind CSS / Custom CSS, Lucide Icons
- **Backend:** Node.js, Express.js, WebSockets
- **Database:** MongoDB
- **Architecture:** RESTful API with modular controllers, services, middleware, and routes

## 📂 Project Structure

```text
QuizFunnel/
├── frontend/               # React Frontend Application
│   ├── dist/               # Production build files
│   ├── public/             # Static assets, PWA icons, manifest.json
│   ├── src/
│   │   ├── api/            # API integration modules
│   │   ├── components/     # Reusable UI components
│   │   ├── context/        # React context providers
│   │   ├── pages/          # Application views/pages
│   │   ├── utils/          # Helper utilities & functions
│   │   ├── App.jsx         # Main root component
│   │   ├── index.css       # Global styling & Tailwind directives
│   │   └── main.jsx        # Entry point
│   ├── package.json
│   └── vite.config.js      # Vite configuration
├── scripts/                # Automation and PWA generation scripts (PowerShell)
├── backend/                # Express Backend Service
│   ├── config/             # Database and app configurations
│   ├── controllers/        # Request controllers & business logic
│   ├── middleware/         # Custom authentication & error middlewares
│   ├── models/             # Database schemas
│   ├── routes/             # API routing endpoints
│   ├── services/           # Core application services
│   ├── socket/             # Real-time WebSocket handlers
│   ├── utils/              # Server helper utilities
│   ├── index.js            # Server entry point
│   └── package.json
├── .env.example            # Environment variable template
└── README.md               # Project documentation
```

## 🤝 Contributing

Contributions, bug reports, and feature suggestions are welcome!
1. Fork the repository.
2. Create a feature branch (`git checkout -b feature/your-feature`).
3. Commit your changes and open a Pull Request.

## 📄 License

This project is open source under the **MIT License**. See the `LICENSE` file for details.

## 👤 Author

**Ashutosh Gupta**  
B.Tech Computer Science Engineering, GL Bajaj Group of Institutions, Mathura

- GitHub: https://github.com/ashutoshgupta16966-creator
- LinkedIn: https://www.linkedin.com/in/ashutosh-gupta-910148381
