import { generatePath, Navigate, useLocation, useParams } from 'react-router-dom';

/** An address a page used to have: lands on where it lives now, keeping the ids in its
 *  path, its query and its hash, so old links and bookmarks keep working. */
export default function Moved({ to }: { to: string }) {
  const params = useParams();
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: generatePath(to, params), search, hash }} replace={true} />;
}
