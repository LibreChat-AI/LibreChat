import { Navigate, useNavigation } from 'react-router-dom';

/**
 * The start page leads to a new chat, except while the person is on the way to another page: after
 * a sign-in that is the one they came for, and its route may still have to load.
 */
export default function Home() {
  const { state } = useNavigation();
  return state === 'idle' ? <Navigate to="/c/new" replace={true} /> : null;
}
