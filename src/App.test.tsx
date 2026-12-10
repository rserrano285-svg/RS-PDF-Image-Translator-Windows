import { render, screen } from '@testing-library/react';
import App from './App';

beforeEach(() => {
  window.localStorage.removeItem('pdfTranslator:dark');
  document.documentElement.classList.remove('dark');
});

test('renders the translator app header', () => {
  render(<App />);
  expect(screen.getByText('PDF Image Translator')).toBeInTheDocument();
});

test('opens in dark mode by default', () => {
  render(<App />);
  expect(document.documentElement).toHaveClass('dark');
  expect(screen.getByRole('button', { name: 'Modo claro' })).toBeInTheDocument();
});

test('keeps the saved light theme preference', () => {
  window.localStorage.setItem('pdfTranslator:dark', 'false');
  render(<App />);
  expect(document.documentElement).not.toHaveClass('dark');
  expect(screen.getByRole('button', { name: 'Modo oscuro' })).toBeInTheDocument();
});
