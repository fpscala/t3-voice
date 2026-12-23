"""Converts a Hugging Face Whisper checkpoint to the MLX layout (half precision). usage: whisper-convert.py <src> <dst>"""
import sys,json,re,mlx.core as mx,os
src,dst=sys.argv[1:3]; c=json.load(open(src+'/config.json')); w=mx.load(src+'/model.safetensors'); out={}
R=[('.layers.','.blocks.'),('encoder_attn_layer_norm','cross_attn_ln'),('self_attn_layer_norm','attn_ln'),('encoder_attn','cross_attn'),('self_attn','attn'),
('k_proj','key'),('v_proj','value'),('q_proj','query'),('out_proj','out'),('fc1','mlp1'),('fc2','mlp2'),('final_layer_norm','mlp_ln'),
('encoder.layer_norm','encoder.ln_post'),('decoder.layer_norm','decoder.ln'),('embed_tokens','token_embedding'),('decoder.embed_positions.weight','decoder.positional_embedding')]
for k,v in w.items():
    if k.startswith('proj_out') or 'encoder.embed_positions' in k: continue
    k=k.removeprefix('model.')
    for a,b in R: k=k.replace(a,b)
    if re.search(r'conv\d\.weight',k): v=v.swapaxes(1,2)
    out[k]=v.astype(mx.float16)
os.makedirs(dst,exist_ok=True); mx.save_safetensors(dst+'/weights.safetensors',out)
json.dump(dict(n_mels=c['num_mel_bins'],n_audio_ctx=c['max_source_positions'],n_audio_state=c['d_model'],n_audio_head=c['encoder_attention_heads'],n_audio_layer=c['encoder_layers'],n_vocab=c['vocab_size'],n_text_ctx=c['max_target_positions'],n_text_state=c['d_model'],n_text_head=c['decoder_attention_heads'],n_text_layer=c['decoder_layers']),open(dst+'/config.json','w'))
print(dst,len(out))
