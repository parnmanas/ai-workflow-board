/** Legal/business tool arguments can contain addresses, correspondence and contract terms. */
export function mcpRequestPreview(body: any, accountApp = false): string | undefined {
  const preview = (value: any): any => {
    if (value?.method === 'tools/call' && value.params?.name === 'site_action') {
      return { method: 'tools/call', params: { name: 'site_action' } };
    }
    if (accountApp && value?.method === 'tools/call') {
      return { jsonrpc: value.jsonrpc, id: value.id, method: value.method, params: { name: value.params?.name, arguments: '[app arguments omitted]' } };
    }
    if (value?.method === 'tools/call' && value.params?.name === 'create_library_item') {
      return { jsonrpc: value.jsonrpc, id: value.id, method: value.method, params: { name: value.params.name, arguments: '[library upload omitted]' } };
    }
    if (value?.method === 'tools/call' && ['list_memos', 'save_memo', 'add_memo_file'].includes(value.params?.name)) {
      return { jsonrpc: value.jsonrpc, id: value.id, method: value.method, params: { name: value.params.name, arguments: '[memo omitted]' } };
    }
    if (value?.method === 'tools/call' && ['list_contacts', 'get_contact', 'save_contact'].includes(value.params?.name)) {
      return { jsonrpc: value.jsonrpc, id: value.id, method: value.method, params: { name: value.params.name, arguments: '[contact omitted]' } };
    }
    if (value?.method === 'tools/call' && value.params?.name === 'send_session_message') {
      return { jsonrpc: value.jsonrpc, id: value.id, method: value.method, params: { name: value.params.name, arguments: '[session message omitted]' } };
    }
    if (value?.method === 'tools/call' && ['start_voice_phone_call', 'list_voice_phone_calls', 'get_voice_phone_call', 'cancel_voice_phone_call'].includes(value.params?.name)) {
      return { jsonrpc: value.jsonrpc, id: value.id, method: value.method, params: { name: value.params.name, arguments: '[phone call omitted]' } };
    }
    if (value?.method === 'tools/call' && typeof value.params?.name === 'string' && value.params.name.includes('business')) {
      return { jsonrpc: value.jsonrpc, id: value.id, method: value.method, params: { name: value.params.name, arguments: '[private business arguments omitted]' } };
    }
    return value;
  };
  return JSON.stringify(Array.isArray(body) ? body.map(preview) : preview(body))?.slice(0, 300);
}
