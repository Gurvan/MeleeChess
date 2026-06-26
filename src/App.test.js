import { render, screen } from '@testing-library/react';
import App from './App';

test('renders the app shell', () => {
  render(<App />);
  expect(screen.getByText(/white, pick your team/i)).toBeInTheDocument();
});
