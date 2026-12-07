/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        // Rookery palette: ink and plum, with a brass accent.
        ink: { 50: '#f6f4f8', 100: '#ebe7f0', 200: '#d6cfe0', 400: '#8f84a3', 600: '#4f4563', 800: '#2a2337', 900: '#1b1624' },
        plum: { 100: '#ece6f2', 300: '#c3b4d6', 500: '#8f7fa8', 600: '#76668f', 700: '#5c4f72' },
        brass: { 100: '#fbf1d9', 300: '#f0cf7e', 500: '#d4a12f', 700: '#946d14' },
      },
      fontFamily: {
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
    },
  },
  plugins: [],
}
