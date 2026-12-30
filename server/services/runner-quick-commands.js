export async function listQuickCommands(pool, scene = 'followup') {
  if (!pool) return []
  try {
    const [rows] = await pool.execute(`SELECT command_id AS id, title, prompt FROM runner_quick_commands
      WHERE owner_id = '' AND enabled = 1 AND scene = ? ORDER BY sort_order, command_id`, [scene])
    return rows
  } catch (error) {
    // The optional command table may not yet have been provisioned or upgraded.
    if (error.code === 'ER_NO_SUCH_TABLE' || error.code === 'ER_BAD_FIELD_ERROR') return []
    throw error
  }
}
