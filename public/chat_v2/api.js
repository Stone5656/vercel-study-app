export async function fetchRooms() {
  const response = await fetch('/api/chat/v2/rooms', {
    method: 'GET',
    headers: {
      Accept: 'application/json',
    },
  });

  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok || !body || body.ok !== true) {
    const message = body?.error?.message ?? 'ルーム一覧の取得に失敗しました';
    const code = body?.error?.code ?? 'INTERNAL_ERROR';
    return {
      ok: false,
      status: response.status,
      error: { code, message },
    };
  }

  return {
    ok: true,
    rooms: Array.isArray(body.rooms) ? body.rooms : [],
    maxRooms: typeof body.maxRooms === 'number' ? body.maxRooms : 5,
  };
}

export async function createRoom({ name, password, durationMinutes }) {
  const response = await fetch('/api/chat/v2/rooms', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      name,
      password,
      durationMinutes,
    }),
  });

  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok || !body || body.ok !== true) {
    const message = body?.error?.message ?? 'ルームの作成に失敗しました';
    const code = body?.error?.code ?? 'INTERNAL_ERROR';
    return {
      ok: false,
      status: response.status,
      error: { code, message },
    };
  }

  return {
    ok: true,
    room: body.room,
  };
}
